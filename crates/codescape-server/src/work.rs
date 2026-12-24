//! What agents did, kept in memory: the one source for the page's list and path, and
//! for the answer to "what did claude do".
//!
//! It goes back to the start of the server at most, holds paths and the kind of
//! action, and never the text of an event. A file is named only if it was on the map
//! when it was touched and its path is on the map now (BASELINE, I16). So a hidden
//! configuration file, a deleted file and the old name of a renamed one are counted
//! and not named, and nothing sent tells one of them from another.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::Arc;

use serde::Serialize;

use codescape_model::events::{PresenceEvent, PresenceKind};

use crate::agents::STALE_MS;

/// Most actions sent to a page, the latest ones.
pub const MAX_STEPS: usize = 2000;
/// Most touches of a file kept of one agent, the latest ones.
const MAX_KEPT: usize = 10_000;
/// Most touches kept of all agents together.
const MAX_KEPT_IN_ALL: usize = 100_000;
/// Most agents kept, subagents counted.
const MAX_AGENTS: usize = 5_000;
/// Most sessions listed, the latest ones.
pub const MAX_LISTED: usize = 200;

/// The files on the map at this moment, by path, with their node ids.
pub type OnMap = HashMap<Arc<str>, u32>;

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
    /// Files it changed, on the map now or not.
    pub changed: usize,
    /// Files it read and did not change.
    pub read: usize,
}

/// A file an agent touched that is on the map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct File {
    /// Repository-relative path.
    pub path: String,
    /// Its node id.
    pub node: u32,
}

/// One action on one file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Step {
    /// Index into [`Work::files`]; `None` for a file that is no longer on the map.
    pub file: Option<usize>,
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
    /// Its files that are on the map, in the order it came to them.
    pub files: Vec<File>,
    /// How many others it touched that are no longer on the map.
    pub gone: usize,
    /// Its actions, oldest first.
    pub steps: Vec<Step>,
    /// Earlier actions left out of `steps`.
    pub omitted: usize,
    /// Files that are on the map and left out of `files`, because all that was done to
    /// them is in the actions left out.
    pub unlisted: usize,
    /// Its oldest actions are no longer kept, nor counted.
    pub cut: bool,
    /// Actions on files that were not on the map: new, hidden or outside it.
    pub unmapped: usize,
    /// The session's id, for a subagent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<u32>,
    /// Its subagents, in the order they came.
    pub subagents: Vec<Agent>,
    /// The file it touched most, and how often, when that was more than once and the
    /// file is on the map.
    #[serde(skip)]
    pub most_touched: Option<(String, usize)>,
}

/// One file in one action.
struct Touch {
    path: Arc<str>,
    ts_ms: u64,
    changed: bool,
}

/// What is kept of one agent.
struct Past {
    label: String,
    parent: Option<String>,
    from_ms: u64,
    to_ms: u64,
    left: bool,
    /// Oldest first.
    touches: VecDeque<Touch>,
    /// How many of `touches` each file has, and how many of those changed it.
    files: HashMap<Arc<str>, (u32, u32)>,
    /// How many files have been changed. Kept, since every list and many an answer
    /// needs the counts of all agents.
    changed: usize,
    /// Its oldest touches have been dropped.
    cut: bool,
    unmapped: usize,
}

impl Past {
    fn agent(&self, id: u32, now_ms: u64) -> Agent {
        Agent {
            id,
            label: self.label.clone(),
            parent: self.parent.clone(),
            here: !self.left && now_ms.saturating_sub(self.to_ms) < STALE_MS,
            from_ms: self.from_ms,
            to_ms: self.to_ms,
            changed: self.changed,
            read: self.files.len() - self.changed,
        }
    }

    /// Put a touch in its place in time.
    fn add(&mut self, path: &str, ts_ms: u64, changed: bool) {
        let known = self.files.get_key_value(path);
        let path = known.map_or_else(|| path.into(), |(p, _)| p.clone());
        let tally = self.files.entry(path.clone()).or_default();
        tally.0 += 1;
        if changed {
            tally.1 += 1;
            self.changed += usize::from(tally.1 == 1);
        }
        let at = self.touches.partition_point(|t| t.ts_ms <= ts_ms);
        let touch = Touch {
            path,
            ts_ms,
            changed,
        };
        self.touches.insert(at, touch);
    }

    /// Forget the oldest touch.
    fn drop_oldest(&mut self) {
        let Some(t) = self.touches.pop_front() else {
            return;
        };
        self.cut = true;
        let Some(tally) = self.files.get_mut(&t.path) else {
            return;
        };
        tally.0 -= 1;
        if t.changed {
            tally.1 -= 1;
            self.changed -= usize::from(tally.1 == 0);
        }
        if tally.0 == 0 {
            self.files.remove(&t.path);
        }
    }
}

/// What every agent did. Only an event that the ingest listener reported of an agent
/// gets in, so nothing a visitor sends can take the place of any of it. It is bounded
/// for one agent, so that a busy one pushes out nobody, and in all: then whoever has
/// been silent longest is dropped whole.
#[derive(Default)]
pub struct History {
    agents: BTreeMap<u32, Past>,
    /// Touches of all agents together.
    touches: usize,
    /// Agents that have been dropped and not come back, with when they first came.
    dropped: HashMap<u32, u64>,
}

impl History {
    /// Take in one event; anything but an agent's is passed over.
    pub fn record(&mut self, ev: &PresenceEvent) {
        let Some(state) = &ev.agent else {
            return;
        };
        let past = self.agents.entry(ev.actor).or_insert_with(|| {
            // One that comes back after it was dropped lacks what it did before.
            let before = self.dropped.remove(&ev.actor);
            Past {
                label: ev.actor_label.clone(),
                parent: None,
                from_ms: before.unwrap_or(ev.ts_ms),
                to_ms: ev.ts_ms,
                left: false,
                touches: VecDeque::new(),
                files: HashMap::new(),
                changed: 0,
                cut: before.is_some(),
                unmapped: 0,
            }
        });
        past.from_ms = past.from_ms.min(ev.ts_ms);
        // An event may come after a later one.
        if ev.ts_ms >= past.to_ms {
            past.to_ms = ev.ts_ms;
            past.parent.clone_from(&state.parent);
            past.left = state.action == "left";
        }
        let changes = matches!(state.action.as_str(), "edit" | "write");
        let changed = match ev.kind {
            PresenceKind::Update | PresenceKind::Create | PresenceKind::Delete => Some(true),
            // An edit reported as a query is only about to happen.
            PresenceKind::Query if !changes => Some(false),
            _ => None,
        };
        if let Some(changed) = changed {
            if ev.node_ids.is_empty() && (changed || state.action == "read") {
                past.unmapped += 1;
            }
            // A path given twice in one event has one node.
            let mut paths: Vec<&String> = vec![];
            for p in &ev.paths {
                if !paths.contains(&p) {
                    paths.push(p);
                }
            }
            for path in paths.into_iter().take(ev.node_ids.len()) {
                past.add(path, ev.ts_ms, changed);
                self.touches += 1;
            }
            while past.touches.len() > MAX_KEPT {
                past.drop_oldest();
                self.touches -= 1;
            }
        }
        while self.touches > MAX_KEPT_IN_ALL || self.agents.len() > MAX_AGENTS {
            let others = self.agents.iter().filter(|(&id, _)| id != ev.actor);
            let Some((&id, _)) = others.min_by_key(|(_, p)| p.to_ms) else {
                break;
            };
            if let Some(gone) = self.agents.remove(&id) {
                self.touches -= gone.touches.len();
                self.dropped.insert(id, gone.from_ms);
            }
        }
    }

    /// How many agents are not kept any more.
    pub fn dropped(&self) -> usize {
        self.dropped.len()
    }

    /// Whether this agent worked here and is no longer kept.
    pub fn has_dropped(&self, id: u32) -> bool {
        self.dropped.contains_key(&id)
    }

    /// Every agent that is kept, whoever did something last first.
    pub fn everyone(&self, now_ms: u64) -> Vec<Agent> {
        let all = self.agents.iter();
        let mut all: Vec<Agent> = all.map(|(&id, p)| p.agent(id, now_ms)).collect();
        all.sort_by_key(|a| std::cmp::Reverse((a.to_ms, a.id)));
        all
    }

    /// The latest sessions, for a list to choose from. A subagent is found through its
    /// session, unless that is no longer kept.
    pub fn sessions(&self, now_ms: u64) -> Vec<Agent> {
        let mut all = self.everyone(now_ms);
        let labels: HashSet<String> = all.iter().map(|a| a.label.clone()).collect();
        all.retain(|a| a.parent.as_ref().is_none_or(|p| !labels.contains(p)));
        all.truncate(MAX_LISTED);
        all
    }

    /// What the agent `id` did, or `None` when nothing of it is kept. Only files in
    /// `on_map` are named.
    pub fn work_of(&self, id: u32, now_ms: u64, on_map: &OnMap) -> Option<Work> {
        let past = self.agents.get(&id)?;
        // Where each path it touched is in `files`, and how often it touched it.
        let mut index: HashMap<&str, (Option<usize>, usize)> = HashMap::new();
        let mut files: Vec<File> = vec![];
        let mut steps = vec![];
        for t in &past.touches {
            let (file, times) = index.entry(&t.path).or_insert_with(|| {
                let named = on_map.get(&t.path).map(|&node| {
                    files.push(File {
                        path: t.path.to_string(),
                        node,
                    });
                    files.len() - 1
                });
                (named, 0)
            });
            *times += 1;
            steps.push(Step {
                file: *file,
                ts_ms: t.ts_ms,
                changed: t.changed,
            });
        }
        // Of files touched equally often the first; none if one that has gone was touched as often.
        let most = index
            .values()
            .max_by_key(|(file, n)| (*n, file.is_none(), std::cmp::Reverse(*file)));
        let most_touched = most
            .filter(|(_, n)| *n > 1)
            .and_then(|&(file, n)| Some((files[file?].path.clone(), n)));
        let gone = index.values().filter(|(file, _)| file.is_none()).count();
        let mut subagents: Vec<Agent> = self
            .agents
            .iter()
            .filter(|(_, p)| p.parent.as_ref() == Some(&past.label))
            .map(|(&id, p)| p.agent(id, now_ms))
            .collect();
        subagents.sort_by_key(|a| (a.from_ms, a.id));
        Some(Work {
            agent: past.agent(id, now_ms),
            files,
            gone,
            steps,
            omitted: 0,
            unlisted: 0,
            cut: past.cut,
            unmapped: past.unmapped,
            parent_id: past
                .parent
                .as_ref()
                .and_then(|label| self.agents.iter().rev().find(|(_, p)| p.label == *label))
                .map(|(&id, _)| id),
            subagents,
            most_touched,
        })
    }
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
            let Some(file) = step.file else {
                continue;
            };
            step.file = Some(*moved.entry(file).or_insert_with(|| {
                files.push(self.files[file].clone());
                files.len() - 1
            }));
        }
        self.unlisted = self.files.len() - files.len();
        self.files = files;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codescape_model::events::AgentState;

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

    fn on_map(paths: &[&str]) -> OnMap {
        paths
            .iter()
            .zip(1..)
            .map(|(&p, id)| (p.into(), id))
            .collect()
    }

    fn log(events: Vec<PresenceEvent>) -> History {
        let mut log = History::default();
        events.iter().for_each(|e| log.record(e));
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
        let map = on_map(&["a.rs", "b.rs", "z.rs"]);
        let w = log.work_of(1, 61, &map).unwrap();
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
                (Some(0), 20, false),
                (Some(1), 30, false),
                (Some(1), 40, true),
                (Some(0), 50, false)
            ]
        );
        assert!(!serde_json::to_string(&w).unwrap().contains("secret"));
        assert_eq!((w.agent.changed, w.agent.read, w.unmapped), (1, 1, 1));
        assert_eq!((w.agent.from_ms, w.agent.to_ms), (10, 60));
        assert!(!w.agent.here && !w.cut);
        assert_eq!(w.subagents.len(), 1);
        assert_eq!(log.work_of(2, 61, &map).unwrap().parent_id, Some(1));
        assert_eq!((w.most_touched, w.gone), (Some(("a.rs".into(), 2)), 0));
        assert!(
            log.work_of(9, 61, &map).is_none(),
            "a person's past is not shown"
        );
        let ids = |l: Vec<Agent>| l.iter().map(|a| (a.id, a.here)).collect::<Vec<_>>();
        assert_eq!(ids(log.sessions(61)), [(1, false), (3, true)]);
        assert_eq!(ids(log.sessions(41 + STALE_MS)), [(1, false), (3, false)]);
    }

    #[test]
    fn only_the_latest_actions_are_sent_and_the_counts_stay() {
        let name = |k: u64| format!("f{}.rs", k % 7);
        let log = log((0..50)
            .map(|k| ev(1, PresenceKind::Query, "read", &name(k), k))
            .collect());
        let names: Vec<String> = (0..7).map(name).collect();
        let map = on_map(&names.iter().map(String::as_str).collect::<Vec<_>>());
        let w = log.work_of(1, 50, &map).unwrap().latest(3);
        assert_eq!((w.steps.len(), w.omitted, w.agent.read), (3, 47, 7));
        assert_eq!((w.files.len(), w.unlisted), (3, 4));
        let last: Vec<_> = w
            .steps
            .iter()
            .map(|s| (w.files[s.file.unwrap()].path.clone(), s.ts_ms))
            .collect();
        assert_eq!(last, [(name(47), 47), (name(48), 48), (name(49), 49)]);
    }

    #[test]
    fn a_file_that_is_not_on_the_map_now_is_counted_and_in_no_way_named() {
        use PresenceKind::{Query, Update};
        let log = log(vec![
            ev(1, Query, "read", "a.rs", 10),
            ev(1, Update, "edit", "gone/x.rs", 20),
            ev(1, Query, "read", "gone/y.rs", 30),
            ev(1, Query, "read", "gone/x.rs", 40),
            ev(1, Query, "read", "b.rs", 50),
        ]);
        let w = log.work_of(1, 60, &on_map(&["b.rs", "a.rs"])).unwrap();
        assert_eq!((w.agent.changed, w.agent.read, w.gone), (1, 3, 2));
        assert_eq!(w.most_touched, None, "it was one that has gone");
        let sent = serde_json::to_value(w.latest(4)).unwrap();
        assert_eq!(
            sent["files"],
            serde_json::json!([{"path": "b.rs", "node": 1}])
        );
        assert_eq!(
            sent["steps"],
            serde_json::json!([
                {"file": null, "ts_ms": 20, "changed": true},
                {"file": null, "ts_ms": 30, "changed": false},
                {"file": null, "ts_ms": 40, "changed": false},
                {"file": 0, "ts_ms": 50, "changed": false}
            ])
        );
        // Back on the map, it has its name again, and the node it is now.
        let w = log.work_of(1, 60, &on_map(&["gone/x.rs"])).unwrap();
        assert_eq!((w.files.len(), w.files[0].node, w.gone), (1, 1, 3));
        assert_eq!(w.most_touched, Some(("gone/x.rs".into(), 2)));
    }

    #[test]
    fn a_file_read_again_after_a_change_still_counts_as_changed() {
        use PresenceKind::{Query, Update};
        let log = log(vec![
            ev(1, Update, "edit", "a.rs", 10),
            ev(1, Query, "read", "a.rs", 20),
        ]);
        let w = log.work_of(1, 30, &on_map(&["a.rs"])).unwrap();
        assert_eq!((w.agent.changed, w.agent.read), (1, 0));
    }

    #[test]
    fn a_busy_agent_loses_its_own_past_and_nobody_elses() {
        let mut log = log(vec![ev(3, PresenceKind::Query, "read", "a.rs", 1)]);
        let most = MAX_KEPT as u64;
        for ts in 0..most + 5 {
            log.record(&ev(1, PresenceKind::Query, "read", "b.rs", ts));
        }
        let map = on_map(&["a.rs", "b.rs"]);
        let w = log.work_of(1, most, &map).unwrap();
        assert_eq!(
            (w.steps.len(), w.steps[0].ts_ms, w.cut),
            (MAX_KEPT, 5, true)
        );
        assert_eq!(w.agent.from_ms, 0, "when it came is known still");
        // What is dropped is not counted either: these were its only changes and its only a.rs.
        let mut log = History::default();
        log.record(&ev(1, PresenceKind::Update, "edit", "a.rs", 1));
        log.record(&ev(1, PresenceKind::Update, "edit", "b.rs", 2));
        let counts = |log: &History| {
            let a = &log.everyone(most)[0];
            (a.changed, a.read)
        };
        assert_eq!(counts(&log), (2, 0));
        for ts in 3..most + 2 {
            log.record(&ev(1, PresenceKind::Query, "read", "b.rs", ts));
        }
        assert_eq!(counts(&log), (1, 0));
        log.record(&ev(1, PresenceKind::Query, "read", "b.rs", most + 2));
        assert_eq!(counts(&log), (0, 1));
        let mut log = History::default();
        log.record(&ev(3, PresenceKind::Query, "read", "a.rs", 1));
        let w = log.work_of(3, most, &map).unwrap();
        assert_eq!((w.steps.len(), w.cut, log.dropped()), (1, false, 0));
    }

    #[test]
    fn when_there_is_too_much_whoever_was_silent_longest_is_dropped() {
        let read = |actor: u32, ts: u64| ev(actor, PresenceKind::Query, "read", "a.rs", ts);
        let agents = (MAX_KEPT_IN_ALL / MAX_KEPT) as u32;
        let mut log = History::default();
        for actor in 10..10 + agents {
            for _ in 0..MAX_KEPT {
                log.record(&read(actor, u64::from(actor)));
            }
        }
        assert_eq!(log.dropped(), 0);
        // One that comes late with an old event does not drop itself.
        log.record(&read(5, 1));
        assert!(log.has_dropped(10) && !log.has_dropped(11) && !log.has_dropped(5));
        assert!(log.work_of(10, 50, &OnMap::new()).is_none());
        assert_eq!(log.touches, MAX_KEPT_IN_ALL - MAX_KEPT + 1);
        assert_eq!(log.dropped(), 1);
        // It comes back: no longer one of the dropped, and it says that something is missing.
        log.record(&read(10, 99));
        assert_eq!((log.dropped(), log.has_dropped(10)), (0, false));
        let w = log.work_of(10, 99, &on_map(&["a.rs"])).unwrap();
        assert_eq!((w.cut, w.agent.from_ms, w.steps.len()), (true, 10, 1));
        assert!(!log.work_of(11, 99, &OnMap::new()).unwrap().cut);

        let mut log = History::default();
        for actor in 0..MAX_AGENTS as u32 + 3 {
            log.record(&read(actor, u64::from(actor)));
        }
        assert_eq!((log.agents.len(), log.dropped()), (MAX_AGENTS, 3));
    }

    /// The counts that are kept equal those summed from what is kept, after any run of
    /// events: cuts of one agent, drops of whole agents, returns, late and equal times.
    #[test]
    fn kept_counts_equal_summed_ones_over_random_runs() {
        use PresenceKind::{Query, Update};
        let mut cuts = 0;
        let mut returns = 0;
        let mut drops = 0;
        for seed in 1..=6u64 {
            let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
            let mut next = move |n: u64| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                x % n
            };
            let mut log = History::default();
            let mut gone: std::collections::HashSet<u32> = Default::default();
            // Few agents reach their own limit; many reach the limit of all.
            let agents = if seed % 2 == 0 { 3 } else { 24 };
            for step in 0..4_000u64 {
                let actor = next(agents) as u32;
                let spread = if next(4) == 0 { 2_000 } else { 8 };
                let path = format!("f{}.rs", next(spread));
                let (kind, action) = match next(10) {
                    0 | 1 => (Update, "edit"),
                    _ => (Query, "read"),
                };
                let late = next(5);
                let ts = step / 3 + late * next(50);
                let mut e = ev(actor, kind, action, &path, ts);
                e.actor_label = format!("a{actor}");
                let mut many = 1;
                if next(3) == 0 {
                    many += next(250);
                }
                for k in 1..many {
                    let shift = next(7);
                    e.paths.push(format!("g{}.rs", (k + shift) % 300));
                    e.node_ids.push(k as u32);
                }
                if log.has_dropped(actor) {
                    returns += 1;
                }
                log.record(&e);
                gone.remove(&actor);
                if step % 97 != 0 && step != 3_999 {
                    continue;
                }
                let mut all = 0;
                for a in log.everyone(u64::MAX / 2) {
                    let past = &log.agents[&a.id];
                    let mut summed: HashMap<&str, (u32, u32)> = HashMap::new();
                    for t in &past.touches {
                        let s = summed.entry(&t.path).or_default();
                        s.0 += 1;
                        s.1 += u32::from(t.changed);
                    }
                    let changed = summed.values().filter(|s| s.1 > 0).count();
                    assert_eq!(
                        (a.changed, a.read),
                        (changed, summed.len() - changed),
                        "seed {seed} step {step} actor {}",
                        a.id
                    );
                    assert_eq!(past.files.len(), summed.len());
                    for (p, s) in &summed {
                        assert_eq!(past.files.get(*p), Some(s), "seed {seed} step {step} {p}");
                    }
                    assert!(past
                        .touches
                        .iter()
                        .zip(past.touches.iter().skip(1))
                        .all(|(a, b)| a.ts_ms <= b.ts_ms));
                    assert!(!log.dropped.contains_key(&a.id), "kept and dropped at once");
                    cuts += usize::from(past.cut);
                    all += past.touches.len();
                }
                assert_eq!(all, log.touches, "seed {seed} step {step}");
                drops += log.dropped();
            }
        }
        println!("cuts {cuts}, drops {drops}, returns {returns}");
        assert!(cuts > 0 && drops > 0 && returns > 0);
    }
}
