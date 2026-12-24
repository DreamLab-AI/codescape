//! Execute a typed [`Command`] against a repository's graph.
//!
//! Every path into this module (typed, spoken, Loom) arrives as a validated
//! `Command`. Graph commands answer with highlighted nodes and edges; view
//! commands (filters, zoom, follow, timeline) are echoed back in
//! `QueryResult.command` as the command's JSON for the client to apply, with a
//! short spoken acknowledgement. Nothing here dispatches work to agents:
//! `ask` needs a signed intent from the speaker's browser (P6).

use std::collections::{HashSet, VecDeque};

use codescape_collab::{fuzzy_rank, ActorKind, ActorRegistry, Command, Entry, Target};
use codescape_ingest::{IngestError, Ingestor};
use codescape_model::events::{PresenceEvent, PresenceKind, QueryResult};
use codescape_model::{CodeNode, GraphSnapshot, NodeKind, Relation};

use codescape_server::meant::{meant, Known};
use codescape_server::work::{self, Agent};

use crate::engine::{RepoEngine, STALE_ACTOR_MS};

/// Most nodes a relation walk returns.
pub const MAX_WALK_NODES: usize = 500;
/// Candidates offered for disambiguation.
pub const CANDIDATES: usize = 3;

/// Per-client command context.
#[derive(Debug, Clone, Default)]
pub struct CommandCtx {
    /// Its current focus.
    pub focus: Option<u32>,
    /// Candidates from the last name lookup (for "number two").
    pub candidates: Vec<u32>,
    /// Previous focuses (for `back`).
    pub history: Vec<u32>,
}

/// A side effect the caller applies (view focus, presence).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    /// Nothing.
    None,
    /// Move the issuing client's focus.
    Focus(u32),
}

fn describe(s: &GraphSnapshot, idx: &std::collections::HashMap<u32, usize>, id: u32) -> String {
    let Some(n) = idx.get(&id).map(|&i| &s.nodes[i]) else {
        return format!("node {id}");
    };
    match (&n.path, n.span, &n.kind) {
        (Some(p), Some(sp), k) if *k != NodeKind::File => {
            format!("{} {} in {}:{}", n.kind.as_str(), n.label, p, sp.start_line)
        }
        (Some(p), _, NodeKind::File) => format!("file {p}"),
        _ => format!("{} {}", n.kind.as_str(), n.label),
    }
}

/// A candidate's on-screen label: `name — path:line`, `name — path` without a
/// span, or the bare name when the path is unknown, so same-named hits differ.
fn candidate_label(n: &CodeNode) -> String {
    match (&n.path, n.span) {
        (Some(p), _) if **p == *n.label => p.to_string(),
        (Some(p), Some(sp)) => format!("{} — {}:{}", n.label, p, sp.start_line),
        (Some(p), None) => format!("{} — {}", n.label, p),
        (None, _) => n.label.to_string(),
    }
}

/// Search scores below this are noise (observed: real matches ≥ 0.33, unrelated
/// phrases ≈ 0.03), so a name that only matches below it is "not found".
pub const MIN_MATCH_SCORE: f32 = 0.15;

/// Score margin within which a callable candidate beats a better-scored non-callable one.
pub const CALLABLE_MARGIN: f32 = 0.1;

/// Letters and digits only, lower-cased: `Apply_Delta`, `apply-delta` and the spoken
/// `apply delta` are one name.
fn squash(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Whether `asked` names `n` itself rather than something merely similar: the same
/// label up to case and separators or, for files and directories, the path or a
/// trailing part of it, with or without the extension.
pub fn names_exactly(asked: &str, n: &CodeNode) -> bool {
    let want = squash(asked);
    if want.is_empty() {
        return false;
    }
    if squash(&n.label) == want {
        return true;
    }
    if !matches!(n.kind, NodeKind::File | NodeKind::Directory) {
        return false;
    }
    let mut tail: &str = n.path.as_deref().unwrap_or(&n.label);
    loop {
        let stem = match tail.rsplit_once('.') {
            Some((stem, ext)) if !ext.contains('/') => stem,
            _ => tail,
        };
        if squash(tail) == want || squash(stem) == want {
            return true;
        }
        match tail.split_once('/') {
            Some((_, rest)) => tail = rest,
            None => return false,
        }
    }
}

/// A resolved target.
struct Resolved {
    /// The chosen node.
    id: u32,
    /// Every ranked hit, the chosen one first; empty for `this` and `number N`.
    candidates: Vec<(String, u32)>,
    /// The name asked for, when nothing is called that and `id` is only the nearest hit.
    inexact: Option<String>,
}

impl Resolved {
    fn certain(id: u32) -> Self {
        Self {
            id,
            candidates: vec![],
            inexact: None,
        }
    }

    /// `No exact match for X; nearest is Y.`, or nothing when the name was exact.
    fn caveat(
        &self,
        s: &GraphSnapshot,
        idx: &std::collections::HashMap<u32, usize>,
    ) -> Option<String> {
        self.inexact.as_ref().map(|asked| {
            format!(
                "No exact match for {asked}; nearest is {}.",
                describe(s, idx, self.id)
            )
        })
    }
}

/// An error as a viewer may see it: without the path, which says where on the
/// server the repository is.
fn reason(e: &IngestError) -> String {
    match e {
        IngestError::Io { source, .. } => source.to_string(),
        other => other.to_string(),
    }
}

fn resolve(
    ing: &Ingestor,
    t: &Target,
    ctx: &mut CommandCtx,
    s: &GraphSnapshot,
) -> Result<Resolved, String> {
    resolve_pref(ing, t, ctx, s, false)
}

/// Search depth when resolving a name: import stubs (`external`) and same-named
/// types tie with the function asked for, and a longer near miss can outrank an
/// exact name, so the top [`CANDIDATES`] can miss it on a large repository.
pub const RESOLVE_POOL: usize = 12;

/// Move the best-ranked callable within [`CALLABLE_MARGIN`] of the top score to the
/// front, keeping the rest in rank order. `hits` is ranked best first and non-empty.
pub fn prefer_callable(
    mut hits: Vec<(u32, f32)>,
    is_callable: impl Fn(u32) -> bool,
) -> Vec<(u32, f32)> {
    let top = hits.first().map_or(0.0, |h| h.1);
    if let Some(pos) = hits
        .iter()
        .position(|&(id, score)| score >= top - CALLABLE_MARGIN && is_callable(id))
    {
        let h = hits.remove(pos);
        hits.insert(0, h);
    }
    hits
}

/// Resolve a target. An exact name beats a better-scored near miss. With `callable`, a
/// function or method within [`CALLABLE_MARGIN`] of the best match wins (`who calls
/// stable match` means the function, not the struct).
fn resolve_pref(
    ing: &Ingestor,
    t: &Target,
    ctx: &mut CommandCtx,
    s: &GraphSnapshot,
    callable: bool,
) -> Result<Resolved, String> {
    match t {
        Target::Name(name) => {
            let hits: Vec<(u32, f32)> = ing
                .search(name, RESOLVE_POOL)
                .into_iter()
                .filter(|h| h.1 >= MIN_MATCH_SCORE)
                .collect();
            let idx = s.index();
            let is_exact = |id: u32| {
                idx.get(&id)
                    .is_some_and(|&i| names_exactly(name, &s.nodes[i]))
            };
            let (exact, near): (Vec<_>, Vec<_>) = hits.into_iter().partition(|h| is_exact(h.0));
            let inexact = exact.is_empty().then(|| name.clone());
            let order = |hits: Vec<(u32, f32)>| {
                if callable {
                    prefer_callable(hits, |id| {
                        idx.get(&id).is_some_and(|&i| {
                            matches!(s.nodes[i].kind, NodeKind::Function | NodeKind::Method)
                        })
                    })
                } else {
                    hits
                }
            };
            let mut hits = order(exact);
            hits.extend(order(near));
            hits.truncate(CANDIDATES);
            let Some(&(best, _)) = hits.first() else {
                return Err(format!("I could not find {name}."));
            };
            ctx.candidates = hits.iter().map(|h| h.0).collect();
            let candidates = hits
                .iter()
                .map(|&(id, _)| {
                    (
                        idx.get(&id)
                            .map(|&i| candidate_label(&s.nodes[i]))
                            .unwrap_or_default(),
                        id,
                    )
                })
                .collect();
            Ok(Resolved {
                id: best,
                candidates,
                inexact,
            })
        }
        Target::Candidate(k) => ctx
            .candidates
            .get((*k as usize).saturating_sub(1))
            .map(|&id| Resolved::certain(id))
            .ok_or_else(|| format!("There is no candidate number {k}.")),
        Target::This => ctx
            .focus
            .map(Resolved::certain)
            .ok_or_else(|| "Nothing is focused yet.".to_string()),
    }
}

/// A relation walk from the wrong symbol reads as a fact about the right one, so an
/// inexact name is answered with the candidates only: no nodes, no focus. `true` when
/// `out` was answered that way.
fn ask_which(
    r: &Resolved,
    phrase: &str,
    out: &mut QueryResult,
    s: &GraphSnapshot,
    idx: &std::collections::HashMap<u32, usize>,
) -> bool {
    match r.caveat(s, idx) {
        Some(c) => {
            out.answer = format!("{c} Say {phrase} number 1 to use it.");
            true
        }
        None => false,
    }
}

/// BFS over `calls` edges in one direction. Returns nodes (excluding the start) and edge pairs as (caller, callee).
fn walk_calls(
    ing: &Ingestor,
    start: u32,
    depth: u32,
    callers: bool,
) -> (Vec<u32>, Vec<(u32, u32)>) {
    let mut seen: HashSet<u32> = [start].into_iter().collect();
    let mut q: VecDeque<(u32, u32)> = [(start, 0)].into_iter().collect();
    let mut nodes = vec![];
    let mut edges = vec![];
    while let Some((n, d)) = q.pop_front() {
        if d >= depth {
            continue;
        }
        for (m, _) in ing.neighbors(n, Some(&[Relation::Calls]), callers, !callers) {
            edges.push(if callers { (m, n) } else { (n, m) });
            if seen.insert(m) {
                nodes.push(m);
                if nodes.len() >= MAX_WALK_NODES {
                    return (nodes, edges);
                }
                q.push_back((m, d + 1));
            }
        }
    }
    (nodes, edges)
}

fn count(n: usize, one: &str, many: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

/// Most actors named in one answer.
const LISTED: usize = 5;

/// An actor in an answer: the kind first, which nobody can choose, then the name in
/// quotes and isolates, which no person's name can hold.
fn called(a: &Known) -> String {
    let kind = match a.number {
        Some(n) => format!("{} person called", ordinal(n)),
        None if a.agent => "agent".into(),
        None => "person".into(),
    };
    format!("{kind} \u{201c}\u{2068}{}\u{2069}\u{201d}", a.label)
}

/// Everybody a name may mean: the people connected, and the agents heard in the last
/// [`STALE_ACTOR_MS`]. Those silent for longer are off the page's map and list, and a
/// session that ended without a word would make every later `claude` ambiguous.
fn everybody(repo: &RepoEngine, now_ms: u64) -> Vec<Known> {
    let mut people = repo.people_here();
    let c = repo.collab.lock();
    let mut all: Vec<Known> = c
        .registry
        .actors()
        .filter(|a| {
            a.kind == ActorKind::Human || now_ms.saturating_sub(a.last_seen_ms) < STALE_ACTOR_MS
        })
        .map(|a| Known {
            id: a.id,
            label: a.label.clone(),
            number: people.remove(&a.id).and_then(|w| w.number),
            agent: a.kind == ActorKind::Agent,
        })
        .collect();
    // The registry forgets the idle, who are still here.
    all.extend(people.into_values().map(|w| Known {
        id: w.id,
        label: w.name,
        number: w.number,
        agent: false,
    }));
    all
}

/// The one whom `asked` means, or an answer that says why there is none.
fn the_one(asked: &str, all: &[Known], out: &mut QueryResult) -> Option<Known> {
    let fit = meant(asked, all);
    out.actors = fit.iter().map(|k| k.id).collect();
    match fit[..] {
        [one] => return Some(one.clone()),
        [] => {
            let near = fuzzy_rank(asked, all.iter().map(|k| (k.id, k.label.as_str())), 1);
            let near = near.first().filter(|n| n.1 >= MIN_MATCH_SCORE);
            let near = near.and_then(|n| all.iter().find(|k| k.id == n.0));
            out.answer = near.map_or_else(
                || format!("Nobody here is called {asked}."),
                |k| format!("Nobody here is called {asked}; nearest is {}.", called(k)),
            );
        }
        _ => out.answer = which(asked, &fit),
    }
    None
}

/// Asks which of several is meant.
fn which(asked: &str, fit: &[&Known]) -> String {
    let mut who: Vec<String> = fit.iter().take(LISTED).map(|k| called(k)).collect();
    if let more @ 1.. = fit.len().saturating_sub(LISTED) {
        who.push(format!("and {more} more"));
    }
    let how = if fit.iter().any(|k| k.number.is_some()) {
        "Add the number, 1 for whoever has none."
    } else {
        "Say more of the name, or press one in the lists."
    };
    let n = fit.len();
    format!("{asked} may be any of {n}: {}. {how}", who.join("; "))
}

/// Which of the agents recorded `asked` means: one that is here before one that has
/// gone. `Err` says why there is not one, after `out.actors` is set.
fn the_worker(
    asked: &str,
    all: &[Agent],
    repo: &RepoEngine,
    now_ms: u64,
    out: &mut QueryResult,
) -> Option<u32> {
    let known = |here: bool| -> Vec<Known> {
        let those = all.iter().filter(|a| a.here == here);
        those
            .map(|a| Known {
                id: a.id,
                label: a.label.clone(),
                number: None,
                agent: true,
            })
            .collect()
    };
    for known in [known(true), known(false)] {
        let mut fit = meant(asked, &known);
        // As `known` is: whoever did something last comes first.
        fit.sort_by_key(|k| all.iter().position(|a| a.id == k.id));
        out.actors = fit.iter().map(|k| k.id).collect();
        match fit[..] {
            [one] => return Some(one.id),
            [] => {}
            _ => {
                out.answer = which(asked, &fit);
                return None;
            }
        }
    }
    let people = everybody(repo, now_ms);
    out.answer = match meant(asked, &people)[..] {
        [one, ..] if !one.agent => {
            format!(
                "{} is no agent; only what agents did is shown.",
                called(one)
            )
        }
        _ => match repo.collab.lock().history.dropped() {
            0 => format!("No agent called {asked} has worked here since the server started."),
            n => format!(
                "Nothing is kept of an agent called {asked}; {} dropped to make room.",
                count(n, "earlier agent was", "earlier agents were")
            ),
        },
    };
    None
}

/// `agent “x” changed 3 files and read 4 others`.
fn how_much(a: &Agent) -> String {
    let who = called(&Known {
        id: a.id,
        label: a.label.clone(),
        number: None,
        agent: true,
    });
    let files = |n| count(n, "file", "files");
    match (a.changed, a.read) {
        (0, 0) => format!("{who} touched no file on this map"),
        (0, r) => format!("{who} read {}", files(r)),
        (c, 0) => format!("{who} changed {}", files(c)),
        (c, r) => format!(
            "{who} changed {} and read {}",
            files(c),
            count(r, "other", "others")
        ),
    }
}

/// The file and the folder it is in: a whole path is too long to be said.
fn tail(path: &str) -> &str {
    let cut = path.rmatch_indices('/').nth(1);
    cut.map_or(path, |(at, _)| &path[at + 1..])
}

fn span(ms: u64) -> String {
    match ms / 1000 {
        s @ 0..60 => count(s as usize, "second", "seconds"),
        s @ 60..3600 => count((s / 60) as usize, "minute", "minutes"),
        s => count((s / 3600) as usize, "hour", "hours"),
    }
}

/// Said in place of the name of a file that has left the map.
const OFF_MAP: &str = "a file that is no longer on the map";

/// Said of an agent whose oldest actions are not kept.
const CUT: &str = "; its oldest actions are not counted";

/// What one agent did, in two sentences from what the page lists.
fn told(w: &work::Work, now_ms: u64) -> String {
    let mut said = how_much(&w.agent);
    let (Some(first), Some(last)) = (w.steps.first(), w.steps.last()) else {
        if w.unmapped > 0 {
            said.push_str(", only others");
        }
        if w.cut {
            said.push_str(CUT);
        }
        return format!("{said}{}.", helpers(w));
    };
    if last.ts_ms - first.ts_ms >= 1000 {
        said.push_str(&format!(" in {}", span(last.ts_ms - first.ts_ms)));
    }
    if let Some((path, n)) = &w.most_touched {
        said.push_str(&format!(", most often {} ({n} times)", tail(path)));
    }
    match (w.gone, w.agent.changed + w.agent.read) {
        (0, _) => {}
        (1, 1) => said.push_str("; it is no longer on the map"),
        (gone, all) if gone == all => said.push_str("; none of them is on the map any more"),
        (1, _) => said.push_str("; 1 of them is no longer on the map"),
        (gone, _) => said.push_str(&format!("; {gone} of them are no longer on the map")),
    }
    if w.cut {
        said.push_str(CUT);
    }
    let what = if last.changed { "changed" } else { "read" };
    let path = last.file.map_or(OFF_MAP, |f| tail(&w.files[f].path));
    let ago = span(now_ms.saturating_sub(last.ts_ms));
    let gone = if w.agent.here { "" } else { " and has gone" };
    format!(
        "{said}. Last it {what} {path} {ago} ago{gone}{}.",
        helpers(w)
    )
}

/// That it had subagents, whose work is not counted in its own.
fn helpers(w: &work::Work) -> String {
    match w.subagents.len() {
        0 => String::new(),
        1 => "; its subagent is listed apart".into(),
        n => format!("; its {n} subagents are listed apart"),
    }
}

/// The last thing `actor` did. Coming in, or looking at nothing, is no activity.
fn last_deed(registry: &ActorRegistry, actor: u32) -> Option<&PresenceEvent> {
    let events = registry.recent(actor, usize::MAX).into_iter();
    events
        .filter(|e| {
            e.kind != PresenceKind::Focus
                || !e.paths.is_empty()
                || e.node_ids.iter().any(|&n| n != 0)
        })
        .max_by_key(|e| e.ts_ms)
}

fn ordinal(n: u32) -> String {
    let end = match (n % 10, n % 100) {
        (_, 11..=13) => "th",
        (1, _) => "st",
        (2, _) => "nd",
        (3, _) => "rd",
        _ => "th",
    };
    format!("{n}{end}")
}

fn verb(kind: PresenceKind) -> &'static str {
    match kind {
        PresenceKind::Query => "read",
        PresenceKind::Update => "edited",
        PresenceKind::Create => "created",
        PresenceKind::Delete => "deleted",
        PresenceKind::Say => "said",
        PresenceKind::Focus => "looked at",
    }
}

/// Run `cmd`. Holds the ingest lock for graph commands only.
pub fn execute(
    repo: &RepoEngine,
    cmd: &Command,
    ctx: &mut CommandCtx,
    now_ms: u64,
) -> (QueryResult, Effect) {
    let mut out = QueryResult {
        command: serde_json::to_string(cmd).unwrap_or_default(),
        ..Default::default()
    };
    let published = repo.current();
    let s = &published.snapshot;
    let idx = &published.index;
    let mut effect = Effect::None;

    let graph = |ctx: &mut CommandCtx,
                 out: &mut QueryResult,
                 f: &mut dyn FnMut(
        &Ingestor,
        &mut CommandCtx,
        &mut QueryResult,
    ) -> Result<(), String>| {
        let ing = repo.ingest.read();
        if let Err(e) = f(&ing, ctx, out) {
            out.answer = e;
        }
    };

    match cmd {
        Command::Focus(t) => graph(ctx, &mut out, &mut |ing, ctx, out| {
            let r = resolve(ing, t, ctx, s)?;
            let (id, cands) = (r.id, &r.candidates);
            out.node_ids = vec![id];
            out.answer = r
                .caveat(s, idx)
                .unwrap_or_else(|| format!("Focused {}.", describe(s, idx, id)));
            if cands.len() > 1 {
                out.answer.push_str(&format!(
                    " Also: {}.",
                    cands[1..]
                        .iter()
                        .enumerate()
                        .map(|(i, c)| format!("number {} {}", i + 2, c.0))
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
            out.candidates = r.candidates;
            effect = Effect::Focus(id);
            Ok(())
        }),
        Command::Explain(t) => graph(ctx, &mut out, &mut |ing, ctx, out| {
            let r = resolve(ing, t, ctx, s)?;
            let id = r.id;
            let caveat = r.caveat(s, idx);
            out.candidates = r.candidates;
            out.node_ids = vec![id];
            let ex = ing
                .explain(id, 1500)
                .map_err(|e| format!("I could not read that: {}", reason(&e)))?;
            out.answer = match caveat {
                Some(c) => format!("{c} {}", ex.summary),
                None => ex.summary,
            };
            effect = Effect::Focus(id);
            Ok(())
        }),
        Command::Callers { target, depth } | Command::Callees { target, depth } => {
            let callers = matches!(cmd, Command::Callers { .. });
            graph(ctx, &mut out, &mut |ing, ctx, out| {
                let r = resolve_pref(ing, target, ctx, s, true)?;
                let id = r.id;
                let phrase = if callers { "callers of" } else { "callees of" };
                let unsure = ask_which(&r, phrase, out, s, idx);
                out.candidates = r.candidates;
                if unsure {
                    return Ok(());
                }
                let (nodes, edges) = walk_calls(ing, id, *depth, callers);
                out.answer = format!(
                    "{} {} {}.",
                    count(
                        nodes.len(),
                        if callers { "caller" } else { "callee" },
                        if callers { "callers" } else { "callees" }
                    ),
                    if callers { "reach" } else { "reached from" },
                    describe(s, idx, id)
                );
                out.node_ids = std::iter::once(id).chain(nodes).collect();
                out.edge_pairs = edges;
                effect = Effect::Focus(id);
                Ok(())
            })
        }
        Command::Affected { target, depth } => graph(ctx, &mut out, &mut |ing, ctx, out| {
            let r = resolve(ing, target, ctx, s)?;
            let id = r.id;
            let unsure = ask_which(&r, "affected by", out, s, idx);
            out.candidates = r.candidates;
            if unsure {
                return Ok(());
            }
            let hits = ing.affected(id, *depth);
            out.answer = format!(
                "{} within {} of {}.",
                count(hits.len(), "node depends on it", "nodes depend on it"),
                count(*depth as usize, "hop", "hops"),
                describe(s, idx, id)
            );
            out.node_ids = std::iter::once(id)
                .chain(hits.into_iter().map(|h| h.0).take(MAX_WALK_NODES))
                .collect();
            effect = Effect::Focus(id);
            Ok(())
        }),
        Command::Path { from, to } => graph(ctx, &mut out, &mut |ing, ctx, out| {
            let from = resolve(ing, from, ctx, s)?;
            let to = resolve(ing, to, ctx, s)?;
            let (a, b) = (from.id, to.id);
            match ing.shortest_path(a, b) {
                Some(p) => {
                    out.edge_pairs = p.windows(2).map(|w| (w[0], w[1])).collect();
                    out.answer = format!(
                        "{} from {} to {}.",
                        count(p.len().saturating_sub(1), "hop", "hops"),
                        describe(s, idx, a),
                        describe(s, idx, b)
                    );
                    out.node_ids = p.clone();
                    out.path = p;
                }
                None => {
                    out.answer = format!(
                        "No path from {} to {}.",
                        describe(s, idx, a),
                        describe(s, idx, b)
                    )
                }
            }
            for c in [to.caveat(s, idx), from.caveat(s, idx)]
                .into_iter()
                .flatten()
            {
                out.answer = format!("{c} {}", out.answer);
            }
            Ok(())
        }),
        Command::Back => {
            ctx.history.pop();
            match ctx.history.pop() {
                Some(prev) => {
                    out.node_ids = vec![prev];
                    out.answer = format!("Back to {}.", describe(s, idx, prev));
                    effect = Effect::Focus(prev);
                }
                None => out.answer = "Nothing to go back to.".into(),
            }
        }
        Command::Rewind { seconds } => {
            let from = now_ms.saturating_sub(seconds.saturating_mul(1000));
            let c = repo.collab.lock();
            let window = c.timeline.window(from, now_ms);
            let mut nodes: Vec<u32> = vec![];
            let mut seen = HashSet::new();
            let mut actors = HashSet::new();
            let mut events = 0usize;
            let mut revisions = 0usize;
            for e in window {
                match &e.entry {
                    Entry::Presence(p) => {
                        events += 1;
                        actors.insert(p.actor);
                        for &n in &p.node_ids {
                            if seen.insert(n) {
                                nodes.push(n);
                            }
                        }
                    }
                    Entry::Revision(_) => revisions += 1,
                }
            }
            out.answer = format!(
                "In the last {}: {} by {}, touching {}, and {}.",
                count(*seconds as usize, "second", "seconds"),
                count(events, "event", "events"),
                count(actors.len(), "actor", "actors"),
                count(nodes.len(), "node", "nodes"),
                count(revisions, "revision", "revisions")
            );
            out.node_ids = nodes;
        }
        Command::WhatIsDoing { actor } => {
            let mut all = everybody(repo, now_ms);
            if let Some(name) = actor {
                let Some(one) = the_one(name, &all, &mut out) else {
                    return (out, effect);
                };
                all = vec![one];
            }
            let c = repo.collab.lock();
            let mut all: Vec<_> = all
                .iter()
                .map(|a| (last_deed(&c.registry, a.id), a))
                .collect();
            all.sort_by_key(|(deed, _)| std::cmp::Reverse(deed.map(|e| e.ts_ms)));
            let mut parts = vec![];
            for (deed, a) in all.iter().take(LISTED) {
                let who = called(a);
                parts.push(match deed {
                    Some(ev) => {
                        let ago = now_ms.saturating_sub(ev.ts_ms) / 1000;
                        let here = |p: &&String| published.files.contains_key(p.as_str());
                        let named = ev.paths.iter().find(here).map(String::as_str);
                        let what = named
                            .or_else(|| (!ev.paths.is_empty()).then_some(OFF_MAP))
                            .map(str::to_owned)
                            .or_else(|| ev.node_ids.first().map(|&n| describe(s, idx, n)))
                            .or_else(|| ev.text.clone())
                            .unwrap_or_default();
                        // Prompt text is withheld unless --share-agent-text, so a
                        // `Say` may carry nothing to quote.
                        if !what.is_empty() {
                            format!("{who} {} {what} {ago} seconds ago", verb(ev.kind))
                        } else if ev.kind == PresenceKind::Say {
                            format!("{who} sent a message {ago} seconds ago")
                        } else {
                            format!("{who} {} {ago} seconds ago", verb(ev.kind))
                        }
                    }
                    None => format!("{who} has been quiet"),
                });
                out.node_ids.extend(c.registry.focus_of(a.id));
            }
            if let more @ 1.. = all.len().saturating_sub(LISTED) {
                parts.push(format!("and {more} more"));
            }
            out.answer = if parts.is_empty() {
                "Nobody has been active.".into()
            } else {
                format!("{}.", parts.join("; "))
            };
        }
        Command::WhatDid { actor } => {
            let all = repo.collab.lock().history.everyone(now_ms);
            let Some(name) = actor else {
                out.actors = all.iter().map(|a| a.id).collect();
                let mut parts: Vec<String> = all.iter().take(LISTED).map(how_much).collect();
                if let more @ 1.. = all.len().saturating_sub(LISTED) {
                    parts.push(format!("and {more} more"));
                }
                out.answer = if parts.is_empty() {
                    "No agent has worked here since the server started.".into()
                } else {
                    format!("{}.", parts.join("; "))
                };
                return (out, effect);
            };
            if let Some(id) = the_worker(name, &all, repo, now_ms, &mut out) {
                let found = repo
                    .collab
                    .lock()
                    .history
                    .work_of(id, now_ms, &published.files);
                out.answer = found.map(|w| told(&w, now_ms)).unwrap_or_default();
            }
        }
        Command::Ask { actor, .. } => {
            out.answer = format!("Asking {actor} needs a signed intent from your browser, which is not enabled yet. Nothing was sent.");
        }
        Command::Help => {
            out.answer = "Try: focus a name, explain this, who calls this, what does this affect, path from a to b, show only rust, hide tests, zoom out, rewind five minutes, what is everyone doing, what did claude do, follow an agent.".into();
        }
        Command::ShowOnly { lang, community } => {
            out.answer = match (lang, community) {
                (Some(l), Some(c)) => format!("Showing only {} in community {c}.", l.as_str()),
                (Some(l), None) => format!("Showing only {}.", l.as_str()),
                (None, Some(c)) => format!("Showing only community {c}."),
                (None, None) => "Showing everything.".into(),
            };
        }
        Command::IsolateCommunity(c) => {
            let c = c.or_else(|| {
                ctx.focus
                    .and_then(|f| idx.get(&f).map(|&i| s.nodes[i].community))
            });
            match c {
                Some(c) => {
                    out.node_ids = s
                        .nodes
                        .iter()
                        .filter(|n| n.community == c)
                        .map(|n| n.id)
                        .take(MAX_WALK_NODES)
                        .collect();
                    out.answer = format!("Isolating community {c}.");
                }
                None => out.answer = "Focus something first, or name a community number.".into(),
            }
        }
        Command::ShowAll => out.answer = "Showing everything.".into(),
        Command::HideTests => out.answer = "Hiding tests.".into(),
        Command::ZoomIn => out.answer = "Zooming in.".into(),
        Command::ZoomOut => out.answer = "Zooming out.".into(),
        Command::Overview => out.answer = "Overview.".into(),
        Command::Replay => out.answer = "Replaying the timeline.".into(),
        Command::Live => out.answer = "Back to live.".into(),
        Command::Follow { actor } => {
            if let Some(one) = the_one(actor, &everybody(repo, now_ms), &mut out) {
                out.answer = format!("Following {}.", called(&one));
            }
        }
        Command::StopFollowing => out.answer = "Stopped following.".into(),
    }
    if let Effect::Focus(id) = effect {
        ctx.focus = Some(id);
        if ctx.history.last() != Some(&id) {
            ctx.history.push(id);
            if ctx.history.len() > 64 {
                ctx.history.remove(0);
            }
        }
    }
    (out, effect)
}

#[cfg(test)]
mod tests {
    use codescape_collab::parse_command;

    use super::*;

    /// Two files with a unique function, a name defined twice and a call chain.
    const FIXTURE_FILES: [(&str, &str); 3] = [
        (
            "src/wire.rs",
            "pub struct Frame;\n\nimpl Frame {\n    pub fn to_bytes(&self) -> u8 {\n        encode_frame()\n    }\n}\n\npub fn encode_frame() -> u8 {\n    apply_decision()\n}\n",
        ),
        (
            "src/decide.rs",
            "pub fn apply_decision() -> u8 {\n    1\n}\n\npub struct Plan;\n\nimpl Plan {\n    pub fn to_bytes(&self) -> u8 {\n        apply_decision()\n    }\n}\n",
        ),
        (
            "tests/wire_test.rs",
            "fn wire_round_trip() {\n    assert_eq!(2, 1 + 1);\n}\n",
        ),
    ];

    fn fixture_repo(dir: &std::path::Path) -> std::sync::Arc<RepoEngine> {
        use clap::Parser;
        for (path, text) in FIXTURE_FILES {
            let p = dir.join("repo").join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        let repo = format!("fixture={}", dir.join("repo").display());
        let data = dir.join("data");
        let cfg = codescape_server::config::Config::try_parse_from([
            "codescape-server",
            "--repo",
            repo.as_str(),
            "--data-dir",
            data.to_str().unwrap(),
        ])
        .unwrap();
        RepoEngine::open(&cfg, &cfg.repos[0]).unwrap().0
    }

    fn run(repo: &RepoEngine, text: &str) -> (QueryResult, Effect) {
        execute(
            repo,
            &parse_command(text).unwrap(),
            &mut CommandCtx::default(),
            1_000,
        )
    }

    #[test]
    fn an_agent_silent_for_ten_minutes_is_no_longer_meant_by_name() {
        let dir = tempfile::tempdir().unwrap();
        let repo = fixture_repo(dir.path());
        let (then, later) = (5_000_000, 5_000_000 + STALE_ACTOR_MS);
        repo.admit_actor(1, "claude-1111", ActorKind::Agent, then);
        repo.admit_actor(2, "claude-2222", ActorKind::Agent, then + 1);
        let ask = |text: &str, now: u64| {
            let cmd = parse_command(text).unwrap();
            let (r, _) = execute(&repo, &cmd, &mut CommandCtx::default(), now);
            r.actors
        };
        for text in ["follow claude", "what is claude doing"] {
            assert_eq!(ask(text, later - 1), [1, 2], "{text}");
            assert_eq!(ask(text, later), [2], "{text}");
            assert!(ask(text, later + 1).is_empty(), "{text}");
        }
        assert!(ask("follow claude-1111", later).iter().all(|&id| id != 1));
    }

    /// The answer to "what did claude do", from the actions themselves.
    #[test]
    fn what_an_agent_did_is_told_in_two_sentences() {
        let dir = tempfile::tempdir().unwrap();
        let repo = fixture_repo(dir.path());
        let ask = |text: &str, now: u64| {
            let cmd = parse_command(text).unwrap();
            execute(&repo, &cmd, &mut CommandCtx::default(), now).0
        };
        let none = "No agent has worked here since the server started.";
        assert_eq!(ask("what did everyone do", 1).answer, none);
        let did = |id: u32, label: &str, kind: PresenceKind, action: &str, path: &str, ts: u64| {
            let node = repo.current().files.get(path).copied();
            repo.record_presence(PresenceEvent {
                actor: id,
                actor_label: label.into(),
                actor_number: None,
                actor_kind: "agent".into(),
                kind,
                node_ids: node.into_iter().collect(),
                paths: node.map(|_| path.to_owned()).into_iter().collect(),
                text: Some("a secret".into()),
                ts_ms: ts,
                agent: Some(codescape_model::events::AgentState {
                    action: action.into(),
                    parent: label.split_once('/').map(|(p, _)| p.to_owned()),
                }),
            });
        };
        let (q, u) = (PresenceKind::Query, PresenceKind::Update);
        did(1, "claude-1111", q, "read", "src/wire.rs", 0);
        did(1, "claude-1111", q, "read", "src/decide.rs", 60_000);
        did(1, "claude-1111", u, "edit", "src/decide.rs", 240_000);
        let r = ask("what did claude do", 300_000);
        assert_eq!(r.actors, [1]);
        assert_eq!(
            r.answer,
            "agent \u{201c}\u{2068}claude-1111\u{2069}\u{201d} changed 1 file and read 1 other in 4 minutes, \
             most often src/decide.rs (2 times). Last it changed src/decide.rs 1 minute ago."
        );
        // One that is here is meant before one that has gone, and then the one that is left.
        let later = 240_000 + STALE_ACTOR_MS;
        did(2, "claude-2222", q, "read", "src/wire.rs", later);
        did(3, "claude-2222/Explore-1", q, "read", "src/wire.rs", later);
        let r = ask("what did claude do", later + 1000);
        assert_eq!(r.actors, [2]);
        assert!(r
            .answer
            .ends_with("Last it read src/wire.rs 1 second ago; its subagent is listed apart."));
        let r = ask("what did claude 1111 do", later + 1000);
        assert_eq!(r.actors, [1]);
        assert!(r.answer.contains("ago and has gone."), "{}", r.answer);
        assert_eq!(ask("what did explore 1 do", later + 1).actors, [3]);
        // Of several that have gone none is chosen; the latest is named first.
        let r = ask("what did claude do", later * 2);
        assert_eq!(r.actors, [2, 1]);
        assert!(r.answer.starts_with("claude may be any of 2: agent"));
        assert_eq!(ask("what did everyone do", later).actors, [3, 2, 1]);
        // Files that are not on the map now are counted, and never named.
        let gone = |id: u32, label: &str, action: &str, path: &str| {
            repo.record_presence(PresenceEvent {
                actor: id,
                actor_label: label.into(),
                actor_number: None,
                actor_kind: "agent".into(),
                kind: q,
                node_ids: vec![4242],
                paths: vec![path.into()],
                text: None,
                ts_ms: later,
                agent: Some(codescape_model::events::AgentState {
                    action: action.into(),
                    parent: None,
                }),
            });
        };
        gone(5, "gemini-5", "read", "old/gone.rs");
        let said = ask("what did gemini 5 do", later).answer;
        assert!(
            said.ends_with(
                "read 1 file; it is no longer on the map. \
                 Last it read a file that is no longer on the map 0 seconds ago."
            ),
            "{said}"
        );
        gone(5, "gemini-5", "read", "old/gone.rs");
        gone(5, "gemini-5", "read", "old/too.rs");
        let said = ask("what did gemini 5 do", later).answer;
        assert!(
            said.contains("read 2 files; none of them is on the map any more. "),
            "{said}"
        );
        did(5, "gemini-5", q, "read", "src/wire.rs", later);
        let said = ask("what did gemini 5 do", later).answer;
        assert!(
            said.ends_with(
                "read 3 files; 2 of them are no longer on the map. Last it read src/wire.rs 0 seconds ago."
            ),
            "{said}"
        );
        repo.admit_actor(9, "Ann", ActorKind::Human, later);
        let said = ask("what did ann do", later).answer;
        assert!(said.starts_with("person"), "{said}");
        assert!(ask("what did bob do", later)
            .answer
            .starts_with("No agent called bob"));
    }

    /// People's selections, questions said aloud and departures all pass here. None of
    /// them may take the place of anything an agent did.
    #[test]
    fn nothing_a_visitor_sends_pushes_out_what_agents_did() {
        let dir = tempfile::tempdir().unwrap();
        let repo = fixture_repo(dir.path());
        let node = repo.current().files["src/wire.rs"];
        let event = |id: u32, kind: PresenceKind, ts: u64, agent: bool| PresenceEvent {
            actor: id,
            actor_label: if agent { "claude-1111" } else { "Ann" }.into(),
            actor_number: None,
            actor_kind: if agent { "agent" } else { "human" }.into(),
            kind,
            node_ids: vec![node],
            paths: vec!["src/wire.rs".into()],
            text: None,
            ts_ms: ts,
            agent: agent.then(|| codescape_model::events::AgentState {
                action: "read".into(),
                parent: None,
            }),
        };
        repo.record_presence(event(1, PresenceKind::Query, 1, true));
        let revision = |t: u64| repo.collab.lock().timeline.revision_at(t);
        repo.collab.lock().timeline.push_revision(1, 7);
        let history = || {
            let c = repo.collab.lock();
            let work = c.history.work_of(1, 200_000, &repo.current().files);
            (c.history.everyone(200_000), work, c.history.dropped())
        };
        let before = history();
        assert_eq!(before.1.as_ref().unwrap().steps.len(), 1);
        let room = repo.collab.lock().timeline.capacity() as u64;
        for ts in 2..room + 10 {
            repo.admit_actor(9, "Ann", ActorKind::Human, ts);
            repo.record_presence(event(9, PresenceKind::Focus, ts, false));
        }
        repo.record_departure(event(9, PresenceKind::Focus, room + 10, false));
        assert_eq!(history(), before);
        // And "rewind" still finds the agent and the graph beside the people.
        assert_eq!(revision(1), Some(7));
        let first = {
            let c = repo.collab.lock();
            c.timeline.window(0, 1).len()
        };
        assert_eq!(first, 2);
    }

    #[test]
    fn names_match_up_to_case_and_separators() {
        let f = node(
            "apply_delta",
            NodeKind::Function,
            Some("src/delta.rs"),
            Some(1),
        );
        for asked in ["apply_delta", "apply delta", "ApplyDelta", "apply-delta"] {
            assert!(names_exactly(asked, &f), "{asked}");
        }
        for asked in [
            "apply",
            "apply_deltas",
            "delta.rs",
            "GraphDelta::apply",
            "",
            "_",
        ] {
            assert!(!names_exactly(asked, &f), "{asked}");
        }
        let file = node(
            "delta.rs",
            NodeKind::File,
            Some("crates/model/src/delta.rs"),
            None,
        );
        for asked in [
            "delta.rs",
            "delta",
            "src/delta.rs",
            "crates/model/src/delta.rs",
        ] {
            assert!(names_exactly(asked, &file), "{asked}");
        }
        assert!(!names_exactly("model", &file));
        assert!(!names_exactly("elta.rs", &file));
    }

    /// A near miss is named as one, in speech and text alike, and never stands in for
    /// the symbol in a relation query.
    #[test]
    fn an_inexact_name_is_never_answered_as_the_target() {
        let dir = tempfile::tempdir().unwrap();
        let repo = fixture_repo(dir.path());
        for text in [
            "callers of apply_decisions",
            "callees of apply_decisions",
            "affected by apply_decisions",
        ] {
            let mut ctx = CommandCtx::default();
            let (r, effect) = execute(&repo, &parse_command(text).unwrap(), &mut ctx, 0);
            assert!(
                r.answer
                    .starts_with("No exact match for apply_decisions; nearest is function apply_decision in src/decide.rs:1."),
                "{}",
                r.answer
            );
            assert!(r.node_ids.is_empty() && r.edge_pairs.is_empty(), "{text}");
            assert!(!r.candidates.is_empty(), "{text}");
            assert_eq!(effect, Effect::None);
            assert_eq!(ctx.focus, None);
            // The phrase the answer teaches does run.
            let say = r.answer.split("Say ").nth(1).unwrap();
            let say = say.strip_suffix(" to use it.").unwrap();
            let (r, effect) = execute(&repo, &parse_command(say).unwrap(), &mut ctx, 0);
            assert!(!r.node_ids.is_empty(), "{say}: {}", r.answer);
            assert_ne!(effect, Effect::None, "{say}");
        }
        let (r, _) = run(&repo, "focus apply_decisions");
        assert_eq!(r.node_ids.len(), 1, "focus still goes to the nearest");
        assert!(r.answer.starts_with("No exact match for apply_decisions;"));
        let (r, _) = run(&repo, "path from encode_frames to apply_decision");
        assert!(r.answer.starts_with("No exact match for encode_frames;"));
        assert!(!r.path.is_empty());
        let (r, _) = run(&repo, "callers of apply decision");
        assert!(r.answer.starts_with("2 callers reach"), "{}", r.answer);
    }

    /// The desktop client's tests feed these answers to its reducer, so they are the
    /// server's own JSON and never written by hand. Regenerate after a deliberate
    /// change with `CODESCAPE_REGEN_FIXTURES=1 cargo test -p codescape-server queries`.
    #[test]
    fn client_query_fixture_is_what_the_server_answers() {
        const TEXTS: [(&str, &str); 8] = [
            ("unique", "focus encode_frame"),
            ("ambiguous", "focus to_bytes"),
            ("inexact", "focus apply_decisions"),
            ("missing", "focus zzqqxx"),
            ("callers", "callers of apply_decision"),
            ("callers_inexact", "callers of apply_decisions"),
            ("explain", "explain encode_frame"),
            ("path", "path from encode_frame to apply_decision"),
        ];
        let dir = tempfile::tempdir().unwrap();
        let repo = fixture_repo(dir.path());
        let mut snapshot = (*repo.current().snapshot).clone();
        snapshot.generated_at_ms = 0;
        let answers: serde_json::Map<String, serde_json::Value> = TEXTS
            .iter()
            .map(|(name, text)| {
                let v = serde_json::json!({ "text": text, "result": run(&repo, text).0 });
                ((*name).to_string(), v)
            })
            .collect();
        let fresh = serde_json::json!({ "snapshot": snapshot, "answers": answers });
        assert_client_fixture("query_results.json", &fresh);
    }

    /// Every [`Command`] variant as the client receives it. A new variant does not
    /// compile here until it is named, and then fails until it has an utterance.
    #[test]
    fn client_command_fixture_covers_every_command() {
        fn variant(c: &Command) -> &'static str {
            match c {
                Command::Focus(_) => "focus",
                Command::Explain(_) => "explain",
                Command::Callers { .. } => "callers",
                Command::Callees { .. } => "callees",
                Command::Affected { .. } => "affected",
                Command::Path { .. } => "path",
                Command::ShowOnly { .. } => "show_only",
                Command::ShowAll => "show_all",
                Command::HideTests => "hide_tests",
                Command::IsolateCommunity(_) => "isolate_community",
                Command::ZoomIn => "zoom_in",
                Command::ZoomOut => "zoom_out",
                Command::Overview => "overview",
                Command::Back => "back",
                Command::Rewind { .. } => "rewind",
                Command::Replay => "replay",
                Command::Live => "live",
                Command::WhatIsDoing { .. } => "what_is_doing",
                Command::WhatDid { .. } => "what_did",
                Command::Follow { .. } => "follow",
                Command::StopFollowing => "stop_following",
                Command::Ask { .. } => "ask",
                Command::Help => "help",
            }
        }
        const COMMANDS: usize = 23;
        const TEXTS: [&str; 27] = [
            "focus encode_frame",
            "focus this",
            "focus number 2",
            "explain this",
            "callers of encode_frame",
            "callees of encode_frame depth 2",
            "affected by encode_frame",
            "path from encode_frame to apply_decision",
            "show only rust",
            "show only community 1",
            "show all",
            "hide tests",
            "isolate",
            "isolate community 1",
            "zoom in",
            "zoom out",
            "overview",
            "back",
            "rewind 5 minutes",
            "replay",
            "live",
            "what is everyone doing",
            "what did claude do",
            "follow claude",
            "stop following",
            "ask claude to fix the build",
            "help",
        ];
        let dir = tempfile::tempdir().unwrap();
        let repo = fixture_repo(dir.path());
        let id = |text: &str| run(&repo, text).0.node_ids[0];
        let (first, second) = (id("focus apply_decision"), id("focus encode_frame"));
        let mut seen = HashSet::new();
        let list: Vec<serde_json::Value> = TEXTS
            .iter()
            .map(|text| {
                let cmd = parse_command(text).unwrap();
                let mut ctx = CommandCtx {
                    focus: Some(second),
                    candidates: vec![second, first],
                    history: vec![first, second],
                };
                seen.insert(variant(&cmd));
                let (r, _) = execute(&repo, &cmd, &mut ctx, 1_000_000);
                serde_json::json!({ "variant": variant(&cmd), "text": text, "result": r })
            })
            .collect();
        assert_eq!(seen.len(), COMMANDS, "an utterance for every variant");
        assert_client_fixture("commands.json", &serde_json::json!(list));
    }

    /// How the grammar reads each phrase the client sends for a command it parsed
    /// itself (`serverPhrase` in `commands.ts`); its tests compare the two readings.
    #[test]
    fn client_phrase_fixture_is_how_the_grammar_reads_them() {
        const PHRASES: [&str; 26] = [
            "overview",
            "zoom in",
            "zoom out",
            "back",
            "show all",
            "hide tests",
            "replay",
            "live",
            "stop following",
            "isolate",
            "isolate community 3",
            "rewind 30 seconds",
            "rewind 120 seconds",
            "follow claude",
            "show only community 4",
            "show only rust",
            "show only type script",
            "show only java script",
            "show only python",
            "show only go",
            "show only gd script",
            "show only cpp",
            "show only cuda",
            "show only shell",
            "show only nix",
            "show only markdown",
        ];
        let read: serde_json::Map<String, serde_json::Value> = PHRASES
            .iter()
            .map(|p| {
                let command = serde_json::to_string(&parse_command(p).unwrap()).unwrap();
                ((*p).to_string(), command.into())
            })
            .collect();
        assert_client_fixture("phrases.json", &read.into());
    }

    /// Compare `fresh` with a committed client fixture (rewriting it first when asked).
    fn assert_client_fixture(name: &str, fresh: &serde_json::Value) {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../client/src/__tests__/fixtures")
            .join(name);
        if std::env::var_os("CODESCAPE_REGEN_FIXTURES").is_some() {
            let text = serde_json::to_string_pretty(fresh).unwrap() + "\n";
            std::fs::write(&path, text).unwrap();
        }
        let committed = std::fs::read_to_string(&path).unwrap_or_else(|e| {
            panic!(
                "{}: {e}; regenerate with CODESCAPE_REGEN_FIXTURES=1",
                path.display()
            )
        });
        let committed: serde_json::Value = serde_json::from_str(&committed).unwrap();
        assert_eq!(&committed, fresh, "{name} is not what the server answers");
    }

    fn node(label: &str, kind: NodeKind, path: Option<&str>, line: Option<u32>) -> CodeNode {
        CodeNode {
            id: 1,
            key: std::sync::Arc::from(label),
            kind,
            lang: codescape_model::Lang::Rust,
            label: std::sync::Arc::from(label),
            path: path.map(std::sync::Arc::from),
            span: line.map(|l| codescape_model::Span {
                start_line: l,
                end_line: l + 3,
            }),
            parent: 0,
            community: 0,
            cluster: 0,
            importance: 0.0,
            tier: codescape_model::Tier::L2,
            size: 0,
        }
    }

    /// Three `to_bytes` hits must read differently in the candidate list.
    #[test]
    fn candidate_labels_carry_path_and_line() {
        let labels: Vec<String> = [
            node("to_bytes", NodeKind::Method, Some("src/ids.rs"), Some(56)),
            node(
                "to_bytes",
                NodeKind::Method,
                Some("src/persist.rs"),
                Some(120),
            ),
            node("to_bytes", NodeKind::Function, Some("src/wire.rs"), Some(9)),
        ]
        .iter()
        .map(candidate_label)
        .collect();
        assert_eq!(
            labels,
            [
                "to_bytes — src/ids.rs:56",
                "to_bytes — src/persist.rs:120",
                "to_bytes — src/wire.rs:9"
            ]
        );
        assert_eq!(
            candidate_label(&node("ids.rs", NodeKind::File, Some("src/ids.rs"), None)),
            "ids.rs — src/ids.rs"
        );
        assert_eq!(
            candidate_label(&node("README.md", NodeKind::File, Some("README.md"), None)),
            "README.md",
            "a root file is not repeated"
        );
        assert_eq!(
            candidate_label(&node("Ext", NodeKind::Struct, None, None)),
            "Ext",
            "no path: bare name"
        );
    }

    /// The live visionclaw ranking for "stable match": the function is fourth,
    /// behind a struct and two import stubs with tied scores.
    #[test]
    fn callable_beyond_the_first_three_still_wins() {
        let hits = vec![
            (6706, 0.583),
            (26638, 0.583),
            (26500, 0.538),
            (2650, 0.538),
            (77, 0.4),
        ];
        let out = prefer_callable(hits, |id| id == 2650);
        assert_eq!(
            out.iter().map(|h| h.0).collect::<Vec<_>>(),
            vec![2650, 6706, 26638, 26500, 77]
        );
    }

    #[test]
    fn callable_outside_the_margin_does_not_win() {
        let hits = vec![(1, 0.9), (2, 0.5)];
        assert_eq!(prefer_callable(hits.clone(), |id| id == 2), hits);
        assert_eq!(prefer_callable(hits.clone(), |_| false), hits);
    }
}
