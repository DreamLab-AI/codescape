//! The engine side of `:4101` presence ingest.
//!
//! For each event: rewrite paths through the [`PathMap`](codescape_collab::PathMap),
//! assign each to the repository whose root contains it (else by a known
//! relative path, else by suffix match), resolve to file ids, record presence
//! (heat, timeline, `/ws/events`), emit `0x23` actions for `/wss`, and queue
//! edited paths for re-extraction so freshness does not depend on inotify
//! crossing a bind mount.

use std::collections::BTreeMap;
use std::sync::Arc;

use actix_web::web;
use codescape_collab::resolve_paths;
use codescape_model::events::{AgentState, PresenceEvent, PresenceKind};
use codescape_model::wire::agent_action_frame;
use codescape_server::agents::Admission;
use codescape_server::ingest_api::{presence_text, AcceptReport, ActivityBody, ActivitySink};
use codescape_server::now_ms;
use codescape_server::persist::AGENT_IDS;
use codescape_server::xr::action_for;

use crate::engine::RepoEngine;
use crate::state::AppState;

/// How long an agent action beam is shown, in ms.
pub const ACTION_DURATION_MS: u16 = 1500;
/// Future timestamps beyond this skew are replaced by server time.
pub const MAX_CLOCK_SKEW_MS: u64 = 60_000;

/// Whether a hook path may be resolved and queued: a regular file, or a path that
/// no longer exists but is a file the graph knows (a deletion). Directories,
/// unknown vanished paths and `..` components are refused.
pub fn accept_path(rel: &str, abs: &std::path::Path, known_file: bool) -> bool {
    if std::path::Path::new(rel)
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    match std::fs::metadata(abs) {
        Ok(m) => m.is_file(),
        Err(_) => known_file,
    }
}

/// Sink wired to the running engines.
pub struct EngineSink {
    st: web::Data<AppState>,
}

impl EngineSink {
    /// A sink over the app state.
    pub fn new(st: web::Data<AppState>) -> Self {
        Self { st }
    }

    /// Group mapped paths by repository, as repo-relative paths.
    fn assign(&self, mapped: &[String]) -> BTreeMap<usize, Vec<String>> {
        let mut out: BTreeMap<usize, Vec<String>> = BTreeMap::new();
        'paths: for p in mapped {
            if p.starts_with('/') {
                // Roots may nest (an estate root with each member repository
                // also served on its own), so a path under several roots is
                // delivered to each of them.
                let mut hit = false;
                for (i, r) in self.st.repos.iter().enumerate() {
                    if let Some(rel) = r.relative(p) {
                        out.entry(i).or_default().push(rel);
                        hit = true;
                    }
                }
                if hit {
                    continue 'paths;
                }
                // Not under any root: suffix-match against known files.
                for (i, r) in self.st.repos.iter().enumerate() {
                    let pubd = r.current();
                    if let Some(&id) = resolve_paths(&pubd.files, std::slice::from_ref(p)).first() {
                        if let Some(path) = pubd
                            .index
                            .get(&id)
                            .and_then(|&k| pubd.snapshot.nodes[k].path.clone())
                        {
                            out.entry(i).or_default().push(path.to_string());
                            continue 'paths;
                        }
                    }
                }
                tracing::debug!(path = %p, "activity path outside every repository");
            } else {
                let rel = p.trim_start_matches("./").to_string();
                let hit = self
                    .st
                    .repos
                    .iter()
                    .position(|r| r.current().files.contains_key(rel.as_str()));
                // A relative path no repo knows yet (a new file) goes to the first repo.
                out.entry(hit.unwrap_or(0)).or_default().push(rel);
            }
        }
        out
    }

    /// Take an agent, and its subagents, out of every repository.
    fn depart(&self, label: &str, ts: u64) {
        for (label, actor, parent, ts) in self.st.agents.depart(label, ts) {
            self.st.agents.heard(now_ms());
            for repo in &self.st.repos {
                repo.record_departure(PresenceEvent {
                    actor,
                    actor_label: label.clone(),
                    actor_number: None,
                    actor_kind: "agent".into(),
                    kind: PresenceKind::Focus,
                    node_ids: vec![],
                    paths: vec![],
                    text: None,
                    ts_ms: ts,
                    agent: Some(AgentState {
                        action: "left".into(),
                        parent: parent.clone(),
                    }),
                });
            }
        }
    }

    fn record(
        &self,
        repo: &Arc<RepoEngine>,
        body: &ActivityBody,
        actor: u32,
        rels: Vec<String>,
        ts: u64,
    ) -> (usize, usize) {
        let pubd = repo.current();
        // Only files: a directory would make apply_changed re-extract a whole subtree.
        let rels: Vec<String> = rels
            .into_iter()
            .filter(|r| {
                let keep = accept_path(r, &repo.absolute(r), pubd.files.contains_key(r.as_str()));
                if !keep {
                    tracing::debug!(path = %r, "activity path dropped: not a file");
                }
                keep
            })
            .collect();
        let ids = resolve_paths(&pubd.files, &rels);
        let mut kind = body.presence_kind();
        if kind == PresenceKind::Create && !ids.is_empty() {
            kind = PresenceKind::Update;
        }
        if !repo.admit_actor(
            actor,
            &body.actor,
            // What comes this way is an agent, whatever it says of itself.
            codescape_collab::ActorKind::Agent,
            ts,
        ) {
            tracing::warn!(repo = %repo.label, "actor registry full of active actors; activity dropped");
            return (0, 0);
        }
        // Prompts and answers stay private until NIP-98 (`--share-agent-text` restores them).
        let text = presence_text(body, self.st.cfg.share_agent_text);
        let queued = if matches!(
            kind,
            PresenceKind::Update | PresenceKind::Create | PresenceKind::Delete
        ) && !rels.is_empty()
        {
            let abs: Vec<_> = rels.iter().map(|r| repo.absolute(r)).collect();
            let n = abs.len();
            repo.changes.push(abs);
            n
        } else {
            0
        };
        if let Some(action) = action_for(kind).filter(|_| !ids.is_empty()) {
            let evs: Vec<_> = ids
                .iter()
                .map(|&n| (actor, n, action, ts as u32, ACTION_DURATION_MS))
                .collect();
            let _ = repo.actions.send(Arc::new(agent_action_frame(&evs)));
        }
        // Browsers are told only about files that are in the graph: a path the
        // repository ignores (build output, local secrets) is not named.
        let rels: Vec<String> = rels
            .into_iter()
            .filter(|r| pubd.files.contains_key(r.as_str()))
            .collect();
        let n = ids.len();
        repo.record_presence(PresenceEvent {
            actor,
            actor_label: body.actor.clone(),
            actor_number: None,
            actor_kind: codescape_collab::ActorKind::Agent.as_str().into(),
            kind,
            node_ids: ids,
            paths: rels,
            text,
            ts_ms: ts,
            agent: Some(AgentState {
                action: body.action().into(),
                parent: body.parent.clone(),
            }),
        });
        (n, queued)
    }
}

impl ActivitySink for EngineSink {
    fn accept(&self, body: ActivityBody) -> AcceptReport {
        let now = now_ms();
        let ts = body
            .ts_ms
            .filter(|&t| t <= now + MAX_CLOCK_SKEW_MS)
            .unwrap_or(now);
        if body.event == "leave" {
            self.depart(&body.actor, ts);
            return AcceptReport::default();
        }
        self.st.agents.heard(now);
        let starts = matches!(body.event.as_str(), "session_start" | "user_prompt");
        let admission =
            self.st
                .agents
                .admit(&body.actor, body.parent.as_deref(), ts, now, starts, |n| {
                    let id = self.st.actor_id(&AGENT_IDS, n)?;
                    self.st.new_agents.try_acquire().then_some(id)
                });
        let actor = match admission {
            Admission::Here { id, forgot } => {
                if let Some(gone) = forgot {
                    for repo in &self.st.repos {
                        repo.forget_actor(gone);
                    }
                }
                id
            }
            Admission::Late => {
                tracing::debug!(actor = %body.actor, "activity from before the agent left; dropped");
                return AcceptReport::default();
            }
            Admission::Full => {
                tracing::warn!("too many agents, or too many new ones; activity dropped");
                return AcceptReport::default();
            }
        };
        let mapped: Vec<String> = body
            .paths
            .iter()
            .map(|p| self.st.path_map.rewrite(p))
            .collect();
        let mut report = AcceptReport::default();
        let groups = if mapped.is_empty() {
            // Prompts and stops carry no paths: the actor is present in every repo.
            (0..self.st.repos.len()).map(|i| (i, vec![])).collect()
        } else {
            self.assign(&mapped)
        };
        for (i, rels) in groups {
            let repo = self.st.repos[i].clone();
            report.repo.get_or_insert_with(|| repo.label.clone());
            let (n, q) = self.record(&repo, &body, actor, rels, ts);
            report.nodes += n;
            report.queued_paths += q;
        }
        tracing::debug!(actor = %body.actor, event = %body.event, nodes = report.nodes, "activity ingested");
        report
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_files_and_known_deletions_are_accepted() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir(d.path().join("src")).unwrap();
        std::fs::write(d.path().join("src/a.rs"), "fn a() {}").unwrap();
        assert!(accept_path("src/a.rs", &d.path().join("src/a.rs"), false));
        assert!(
            !accept_path("src", &d.path().join("src"), false),
            "a directory is refused"
        );
        assert!(!accept_path("src", &d.path().join("src"), true));
        assert!(
            accept_path("src/gone.rs", &d.path().join("src/gone.rs"), true),
            "a known file that vanished is a deletion"
        );
        assert!(
            !accept_path("src/never.rs", &d.path().join("src/never.rs"), false),
            "an unknown vanished path (e.g. a deleted directory) is refused"
        );
        assert!(!accept_path(
            "../etc/passwd",
            &d.path().join("../etc/passwd"),
            false
        ));
    }

    /// Each new session or subagent takes an id for good, so only so many come in
    /// at once. Whoever is known is not held back, and whoever was gets in later.
    #[test]
    fn only_new_agents_wait_their_turn() {
        use clap::Parser;
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("repo/src")).unwrap();
        std::fs::write(d.path().join("repo/src/a.rs"), "fn a() {}\n").unwrap();
        let repo = format!("t={}", d.path().join("repo").display());
        let data = d.path().join("data");
        let cfg = codescape_server::config::Config::try_parse_from([
            "codescape-server",
            "--repo",
            &repo,
            "--data-dir",
            data.to_str().unwrap(),
            "--port",
            "0",
        ])
        .unwrap();
        let (engine, _threads) = RepoEngine::open(&cfg, &cfg.repos[0]).unwrap();
        let egress =
            codescape_server::egress::EgressAllowlist::from_urls(cfg.egress_urls()).unwrap();
        let public = codescape_server::proxy::PublicOrigin::from_config(&cfg).unwrap();
        let st = web::Data::new(AppState::new(
            std::sync::Arc::new(cfg),
            vec![engine],
            egress,
            codescape_server::auth::build_verifier(false).unwrap(),
            codescape_collab::PathMap::new(),
            codescape_server::origin::OriginPolicy::new(&[]).unwrap(),
            public,
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        ));
        let sink = EngineSink::new(st.clone());
        let send = |actor: &str, event: &str| {
            let body = serde_json::json!({"actor": actor, "kind": "agent", "event": event});
            sink.accept(serde_json::from_value(body).unwrap());
        };
        let here = || st.agents.present().len();
        send("known", "post_tool_use");
        send("gone", "post_tool_use");
        send("gone", "leave");
        // Nobody stays, so the limit on those present is never reached.
        let began = std::time::Instant::now();
        let mut taken = 2;
        for i in 0..1100 {
            let label = format!("w{i}");
            send(&label, "post_tool_use");
            taken += here() - 1;
            send(&label, "leave");
        }
        let most = 1024 + 2 * (began.elapsed().as_secs() as usize + 1);
        assert!((1024..=most).contains(&taken), "{taken} of at most {most}");
        // Use up what has come back since.
        for i in 0..most {
            send(&format!("x{i}"), "post_tool_use");
            send(&format!("x{i}"), "leave");
        }
        send("late", "post_tool_use");
        assert_eq!(here(), 1, "over the limit");
        send("gone", "user_prompt");
        assert_eq!(here(), 2, "a known agent is not held back");
        std::thread::sleep(std::time::Duration::from_millis(700));
        send("late", "post_tool_use");
        assert_eq!(here(), 3, "and the other one comes in with a later event");
    }
}
