//! What agents did, read from the timeline kept in memory: the one source for the
//! page's list and path, and for the answer to "what did claude do".
//!
//! It goes back to the start of the server at most, holds paths and the kind of
//! action, and never the text of an event. A file is named only if it was on the map
//! when it was touched, so a hidden configuration file is counted and not named.

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;

use codescape_collab::{Entry, TimelineLog};
use codescape_model::events::PresenceKind;

use crate::agents::STALE_MS;

/// Most actions sent to a page, the latest ones.
pub const MAX_STEPS: usize = 2000;
/// Most sessions listed, the latest ones.
pub const MAX_LISTED: usize = 200;

/// An agent, and how much it did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Agent {
    /// Actor id.
    pub id: u32,
    /// Its label.
    pub label: String,
    /// The label of its session, for a subagent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Whether it is still here.
    pub here: bool,
    /// Its first and last event, in Unix milliseconds.
    pub from_ms: u64,
    /// See `from_ms`.
    pub to_ms: u64,
    /// Files it changed.
    pub changed: usize,
    /// Files it read and did not change.
    pub read: usize,
}

/// A file an agent touched.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct File {
    /// Repository-relative path.
    pub path: String,
    /// Its node id. The file may have left the graph since.
    pub node: u32,
}

/// One action on one file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Step {
    /// Index into [`Work::files`].
    pub file: usize,
    /// Unix milliseconds.
    pub ts_ms: u64,
    /// Changed it, or only read it.
    pub changed: bool,
}

/// What one agent did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Work {
    /// Who, and how much.
    #[serde(flatten)]
    pub agent: Agent,
    /// Its files, in the order it came to them.
    pub files: Vec<File>,
    /// Its actions, oldest first.
    pub steps: Vec<Step>,
    /// Earlier actions left out of `steps`.
    pub omitted: usize,
    /// The timeline has dropped its oldest events, so there may have been more.
    pub cut: bool,
    /// Actions on files that were not on the map: new, hidden or outside it.
    pub unmapped: usize,
    /// The session's id, for a subagent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<u32>,
    /// Its subagents, in the order they came.
    pub subagents: Vec<Agent>,
}

struct Touch<'a> {
    path: &'a str,
    node: u32,
    ts_ms: u64,
    changed: bool,
}

struct Seen<'a> {
    label: &'a str,
    parent: Option<&'a str>,
    from_ms: u64,
    to_ms: u64,
    left: bool,
    touches: Vec<Touch<'a>>,
    unmapped: usize,
}

impl Seen<'_> {
    fn agent(&self, id: u32, now_ms: u64) -> Agent {
        let mut files: HashMap<&str, bool> = HashMap::new();
        for t in &self.touches {
            *files.entry(t.path).or_default() |= t.changed;
        }
        let changed = files.values().filter(|&&c| c).count();
        Agent {
            id,
            label: self.label.to_owned(),
            parent: self.parent.map(str::to_owned),
            here: !self.left && now_ms.saturating_sub(self.to_ms) < STALE_MS,
            from_ms: self.from_ms,
            to_ms: self.to_ms,
            changed,
            read: files.len() - changed,
        }
    }
}

fn read(log: &TimelineLog) -> BTreeMap<u32, Seen<'_>> {
    let mut all: BTreeMap<u32, Seen<'_>> = BTreeMap::new();
    for e in log.iter() {
        let Entry::Presence(ev) = &e.entry else {
            continue;
        };
        let Some(state) = &ev.agent else {
            continue;
        };
        let seen = all.entry(ev.actor).or_insert_with(|| Seen {
            label: &ev.actor_label,
            parent: None,
            from_ms: ev.ts_ms,
            to_ms: ev.ts_ms,
            left: false,
            touches: vec![],
            unmapped: 0,
        });
        seen.parent = state.parent.as_deref();
        seen.to_ms = ev.ts_ms;
        seen.left = state.action == "left";
        let changes = matches!(state.action.as_str(), "edit" | "write");
        let changed = match ev.kind {
            PresenceKind::Update | PresenceKind::Create | PresenceKind::Delete => true,
            // An edit reported as a query is only about to happen.
            PresenceKind::Query if !changes => false,
            _ => continue,
        };
        if ev.node_ids.is_empty() && (changed || state.action == "read") {
            seen.unmapped += 1;
        }
        // A path given twice in one event has one node.
        let mut paths: Vec<&String> = vec![];
        for p in &ev.paths {
            if !paths.contains(&p) {
                paths.push(p);
            }
        }
        let files = paths.into_iter().zip(&ev.node_ids);
        seen.touches.extend(files.map(|(path, &node)| Touch {
            path,
            node,
            ts_ms: ev.ts_ms,
            changed,
        }));
    }
    all
}

/// Every agent the timeline knows, whoever did something last first.
pub fn everyone(log: &TimelineLog, now_ms: u64) -> Vec<Agent> {
    let mut all: Vec<Agent> = read(log)
        .iter()
        .map(|(&id, seen)| seen.agent(id, now_ms))
        .collect();
    all.sort_by_key(|a| std::cmp::Reverse((a.to_ms, a.id)));
    all
}

/// The latest sessions, for a list to choose from. A subagent is found through its
/// session, unless the timeline no longer has that.
pub fn sessions(log: &TimelineLog, now_ms: u64) -> Vec<Agent> {
    let mut all = everyone(log, now_ms);
    let labels: std::collections::HashSet<String> = all.iter().map(|a| a.label.clone()).collect();
    all.retain(|a| a.parent.as_ref().is_none_or(|p| !labels.contains(p)));
    all.truncate(MAX_LISTED);
    all
}

/// What the agent `id` did, or `None` when the timeline has nothing of it.
pub fn work_of(log: &TimelineLog, id: u32, now_ms: u64) -> Option<Work> {
    let all = read(log);
    let seen = all.get(&id)?;
    let mut index: HashMap<&str, usize> = HashMap::new();
    let mut files: Vec<File> = vec![];
    let steps = seen.touches.iter().map(|t| {
        let file = *index.entry(t.path).or_insert_with(|| {
            files.push(File {
                path: t.path.to_owned(),
                node: t.node,
            });
            files.len() - 1
        });
        // A file that went and came back is where it is now.
        files[file].node = t.node;
        Step {
            file,
            ts_ms: t.ts_ms,
            changed: t.changed,
        }
    });
    let steps = steps.collect();
    let mut subagents: Vec<Agent> = all
        .iter()
        .filter(|(_, s)| s.parent == Some(seen.label))
        .map(|(&id, s)| s.agent(id, now_ms))
        .collect();
    subagents.sort_by_key(|a| (a.from_ms, a.id));
    Some(Work {
        agent: seen.agent(id, now_ms),
        files,
        steps,
        omitted: 0,
        cut: log.len() == log.capacity(),
        unmapped: seen.unmapped,
        parent_id: seen
            .parent
            .and_then(|p| all.iter().rev().find(|(_, s)| s.label == p))
            .map(|(&id, _)| id),
        subagents,
    })
}

impl Work {
    /// Only the latest `most` actions, and the files they were on.
    pub fn latest(mut self, most: usize) -> Self {
        self.omitted = self.steps.len().saturating_sub(most);
        if self.omitted == 0 {
            return self;
        }
        self.steps.drain(..self.omitted);
        let mut moved: HashMap<usize, usize> = HashMap::new();
        let mut files = vec![];
        for step in &mut self.steps {
            step.file = *moved.entry(step.file).or_insert_with(|| {
                files.push(self.files[step.file].clone());
                files.len() - 1
            });
        }
        self.files = files;
        self
    }

    /// The file it touched most, and how often, when that was more than once.
    pub fn most_touched(&self) -> Option<(&str, usize)> {
        let mut times = vec![0; self.files.len()];
        for s in &self.steps {
            times[s.file] += 1;
        }
        let (file, &n) = times.iter().enumerate().rev().max_by_key(|(_, &n)| n)?;
        (n > 1).then(|| (self.files[file].path.as_str(), n))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codescape_model::events::{AgentState, PresenceEvent};

    fn ev(actor: u32, kind: PresenceKind, action: &str, path: &str, ts: u64) -> PresenceEvent {
        let (label, parent) = match actor {
            1 => ("claude-aaaa", None),
            2 => ("claude-aaaa/Explore-1", Some("claude-aaaa".to_owned())),
            _ => ("claude-bbbb", None),
        };
        let node = path.bytes().map(u32::from).sum();
        PresenceEvent {
            actor,
            actor_label: label.into(),
            actor_number: None,
            actor_kind: "agent".into(),
            kind,
            node_ids: if path.is_empty() { vec![] } else { vec![node] },
            paths: if path.is_empty() {
                vec![]
            } else {
                vec![path.into()]
            },
            text: Some("a secret prompt".into()),
            ts_ms: ts,
            agent: Some(AgentState {
                action: action.into(),
                parent,
            }),
        }
    }

    fn log(events: Vec<PresenceEvent>) -> TimelineLog {
        let mut log = TimelineLog::new(10_000);
        events.into_iter().for_each(|e| log.push_presence(e));
        log
    }

    #[test]
    fn an_agents_actions_in_order_whatever_order_they_came_in() {
        use PresenceKind::{Create, Focus, Query, Say, Update};
        let mut person = ev(9, Focus, "", "c.rs", 25);
        person.agent = None;
        let log = log(vec![
            ev(1, Say, "started", "", 10),
            ev(1, Update, "edit", "b.rs", 40),
            ev(1, Query, "read", "a.rs", 20),
            person,
            ev(1, Query, "read", "b.rs", 30),
            // About to edit, a command, and a file that is not on the map.
            ev(1, Query, "edit", "c.rs", 35),
            ev(1, Query, "run", "", 36),
            ev(1, Create, "write", "", 37),
            ev(1, Query, "read", "a.rs", 50),
            ev(2, Query, "read", "z.rs", 45),
            ev(3, Query, "read", "a.rs", 41),
            ev(1, Focus, "left", "", 60),
        ]);
        let w = work_of(&log, 1, 61).unwrap();
        let paths: Vec<&str> = w.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["a.rs", "b.rs"]);
        let steps: Vec<_> = w
            .steps
            .iter()
            .map(|s| (s.file, s.ts_ms, s.changed))
            .collect();
        assert_eq!(
            steps,
            [
                (0, 20, false),
                (1, 30, false),
                (1, 40, true),
                (0, 50, false)
            ]
        );
        assert_eq!((w.agent.changed, w.agent.read, w.unmapped), (1, 1, 1));
        assert_eq!((w.agent.from_ms, w.agent.to_ms), (10, 60));
        assert!(!w.agent.here && !w.cut);
        assert_eq!(w.subagents.len(), 1);
        assert_eq!(work_of(&log, 2, 61).unwrap().parent_id, Some(1));
        assert_eq!(w.most_touched(), Some(("a.rs", 2)));
        assert!(!serde_json::to_string(&w).unwrap().contains("secret"));
        assert!(
            work_of(&log, 9, 61).is_none(),
            "a person's past is not shown"
        );
        let ids = |l: Vec<Agent>| l.iter().map(|a| (a.id, a.here)).collect::<Vec<_>>();
        assert_eq!(ids(sessions(&log, 61)), [(1, false), (3, true)]);
        assert_eq!(ids(sessions(&log, 41 + STALE_MS)), [(1, false), (3, false)]);
    }

    #[test]
    fn only_the_latest_actions_are_sent_and_the_counts_stay() {
        let name = |k: u64| format!("f{}.rs", k % 7);
        let log = log((0..50)
            .map(|k| ev(1, PresenceKind::Query, "read", &name(k), k))
            .collect());
        let w = work_of(&log, 1, 50).unwrap().latest(3);
        assert_eq!((w.steps.len(), w.omitted, w.agent.read), (3, 47, 7));
        let last: Vec<_> = w
            .steps
            .iter()
            .map(|s| (w.files[s.file].path.clone(), s.ts_ms))
            .collect();
        assert_eq!(last, [(name(47), 47), (name(48), 48), (name(49), 49)]);
    }
}
