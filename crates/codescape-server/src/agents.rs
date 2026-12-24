//! Which names belong to agents, and which of them are still here.
//!
//! Only the token-protected ingest listener registers a name. Network clients
//! are refused those names and the `agent` kind, so what a browser shows as an
//! agent came through ingest.

use std::collections::{HashMap, HashSet};

use parking_lot::Mutex;

use crate::names;

/// Most sessions and subagents remembered. The longest gone make way, and their
/// ids and names with them, so agents never use up the ids that guests share.
pub const MAX_AGENTS: usize = 4096;
/// Most agents here at once: half of what a repository's registry holds, so
/// that ingest cannot shut people out.
pub const MAX_PRESENT: usize = 512;
/// An agent silent for this long may be forgotten (the engine's `STALE_ACTOR_MS`).
pub const STALE_MS: u64 = 10 * 60 * 1000;
/// Work reported this soon after a departure began before it: background hooks
/// overlap. A start is believed at once.
pub const LATE_MS: u64 = 3000;

#[derive(Debug)]
struct Entry {
    id: u32,
    parent: Option<String>,
    last_ms: u64,
    departed_ms: Option<u64>,
}

impl Entry {
    fn here(&self, now_ms: u64) -> bool {
        self.departed_ms.is_none() && now_ms.saturating_sub(self.last_ms) < STALE_MS
    }
}

#[derive(Debug, Default)]
struct Inner {
    agents: HashMap<String, Entry>,
    /// Those agents' names as they are read, with how many share each.
    names: HashMap<String, usize>,
    /// The first parts of those names (`claude` of `claude-3f9a`), counted too.
    families: HashMap<String, usize>,
    last_activity_ms: Option<u64>,
}

impl Inner {
    /// Forget the longest gone, else the longest silent, agent; returns its id.
    fn forget_one(&mut self, now_ms: u64) -> Option<u32> {
        let label = self
            .agents
            .iter()
            .filter(|(_, a)| !a.here(now_ms))
            .min_by_key(|(_, a)| (a.departed_ms.is_none(), a.last_ms))
            .map(|(l, _)| l.clone())?;
        uncount(&mut self.names, &names::as_read(&label));
        if let Some(family) = names::family(&label) {
            uncount(&mut self.families, &family);
        }
        self.agents.remove(&label).map(|a| a.id)
    }
}

fn uncount(counts: &mut HashMap<String, usize>, key: &str) {
    if let Some(n) = counts.get_mut(key) {
        *n -= 1;
        if *n == 0 {
            counts.remove(key);
        }
    }
}

/// What became of an event's agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    /// It is here, under this id.
    Here {
        /// Its actor id.
        id: u32,
        /// The id belonged to an agent now forgotten.
        reused: bool,
    },
    /// The event is from before the agent, or its session, left.
    Late,
    /// Too many agents are here.
    Full,
}

/// The agents ingest has reported since boot.
#[derive(Debug, Default)]
pub struct Agents(Mutex<Inner>);

impl Agents {
    /// Whether `name` reads as an agent's: one that has been here, or another
    /// session of the same family.
    pub fn is_agent_name(&self, name: &str) -> bool {
        let s = self.0.lock();
        s.names.contains_key(&names::as_read(name))
            || names::like_a_session(name, |f| s.families.contains_key(f))
    }

    /// Note that an event arrived.
    pub fn heard(&self, now_ms: u64) {
        let mut s = self.0.lock();
        s.last_activity_ms = Some(s.last_activity_ms.map_or(now_ms, |t| t.max(now_ms)));
    }

    /// When the last event arrived; `None` when none has.
    pub fn last_activity_ms(&self) -> Option<u64> {
        self.0.lock().last_activity_ms
    }

    /// The actor ids of the agents that have not left.
    pub fn present(&self) -> HashSet<u32> {
        let s = self.0.lock();
        let here = s.agents.values().filter(|a| a.departed_ms.is_none());
        here.map(|a| a.id).collect()
    }

    /// Register an event from `label` at `ts`, received at `now_ms`. `starts`
    /// says that the event begins work rather than reporting some. A new agent's
    /// id is `alloc(n)` for the `n`th agent, or that of a forgotten one.
    pub fn admit(
        &self,
        label: &str,
        parent: Option<&str>,
        ts: u64,
        now_ms: u64,
        starts: bool,
        alloc: impl FnOnce(u32) -> Option<u32>,
    ) -> Admission {
        let mut s = self.0.lock();
        let left = |l: &str| s.agents.get(l).and_then(|a| a.departed_ms);
        let own = if starts { 0 } else { LATE_MS };
        if left(label).is_some_and(|d| ts <= d + own)
            || parent.and_then(left).is_some_and(|d| ts <= d + LATE_MS)
        {
            return Admission::Late;
        }
        let mut reused = false;
        if !s.agents.get(label).is_some_and(|a| a.here(now_ms))
            && s.agents.values().filter(|a| a.here(now_ms)).count() >= MAX_PRESENT
        {
            return Admission::Full;
        }
        if !s.agents.contains_key(label) {
            let id = if s.agents.len() < MAX_AGENTS {
                alloc(s.agents.len() as u32)
            } else {
                reused = true;
                s.forget_one(now_ms)
            };
            let Some(id) = id else {
                return Admission::Full;
            };
            *s.names.entry(names::as_read(label)).or_default() += 1;
            if let Some(family) = names::family(label) {
                *s.families.entry(family).or_default() += 1;
            }
            s.agents.insert(
                label.to_owned(),
                Entry {
                    id,
                    parent: None,
                    last_ms: ts,
                    departed_ms: None,
                },
            );
        }
        let Some(a) = s.agents.get_mut(label) else {
            return Admission::Full;
        };
        a.parent = parent.map(str::to_owned);
        a.last_ms = a.last_ms.max(ts);
        a.departed_ms = None;
        Admission::Here { id: a.id, reused }
    }

    /// Mark `label` and its subagents as gone at `ts`; returns those that were
    /// here, as `(label, id, parent, time)`. An unknown name is nobody. The time is
    /// never before the agent's last event, or browsers would ignore it.
    pub fn depart(&self, label: &str, ts: u64) -> Vec<(String, u32, Option<String>, u64)> {
        let mut s = self.0.lock();
        let mut gone = Vec::new();
        for (l, a) in &mut s.agents {
            let theirs = l == label || a.parent.as_deref() == Some(label);
            if theirs && a.departed_ms.is_none() {
                let at = ts.max(a.last_ms);
                a.departed_ms = Some(at);
                gone.push((l.clone(), a.id, a.parent.clone(), at));
            }
        }
        gone.sort();
        gone
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: bool = true;
    const WORK: bool = false;

    /// Ids counted out from 1, as the server's pool does.
    fn admit(a: &Agents, label: &str, parent: Option<&str>, ts: u64, starts: bool) -> Admission {
        a.admit(label, parent, ts, ts, starts, |slot| Some(slot + 1))
    }

    fn id(a: &Agents, label: &str, parent: Option<&str>, ts: u64) -> u32 {
        match admit(a, label, parent, ts, START) {
            Admission::Here { id, .. } => id,
            other => panic!("{label}: {other:?}"),
        }
    }

    #[test]
    fn names_are_compared_as_read() {
        let a = Agents::default();
        id(&a, "claude-1f", None, 10);
        for n in [
            "claude-1f",
            " CLAUDE-1F ",
            "claude\u{200b}-1f",
            "claude 1f",
            "сlaude-lf",
            "claude-77aa",
        ] {
            assert!(a.is_agent_name(n), "{n:?}");
        }
        assert!(!a.is_agent_name("claude-1"));
    }

    #[test]
    fn departure_takes_subagents_and_outlasts_late_events() {
        let a = Agents::default();
        let s = id(&a, "s", None, 10_000);
        let x = id(&a, "s/x", Some("s"), 10_001);
        let t = id(&a, "t", None, 10_001);
        assert!(a.depart("nobody", 20_000).is_empty());
        let gone: Vec<u32> = a.depart("s", 20_000).into_iter().map(|g| g.1).collect();
        assert_eq!(gone, [s, x]);
        assert!(a.depart("s", 20_001).is_empty(), "only once");
        // Overlapping background hooks: a little later by the clock is still late.
        for (label, parent, ts, starts) in [
            ("s", None, 19_000, WORK),
            ("s", None, 20_050, WORK),
            ("s/x", Some("s"), 20_050, WORK),
            ("s/y", Some("s"), 20_050, START),
        ] {
            assert_eq!(
                admit(&a, label, parent, ts, starts),
                Admission::Late,
                "{label} {ts}"
            );
        }
        assert_eq!(a.present(), HashSet::from([t]));
        assert!(a.is_agent_name("s/x"), "still reserved");
        assert_eq!(id(&a, "s", None, 20_060), s, "resumed, under its old id");
        assert!(a.present().contains(&s));
    }

    /// Browsers ignore what is older than the agent's last event, so a departure
    /// never is.
    #[test]
    fn a_departure_is_not_older_than_the_last_event() {
        let a = Agents::default();
        id(&a, "s", None, 1000);
        id(&a, "s/x", Some("s"), 1005);
        let gone = a.depart("s", 1002);
        let times: Vec<u64> = gone.iter().map(|g| g.3).collect();
        assert_eq!(times, [1002, 1005]);
    }

    #[test]
    fn work_long_after_a_departure_is_a_return() {
        let a = Agents::default();
        let s = id(&a, "s", None, 1000);
        a.depart("s", 2000);
        let back = admit(&a, "s", None, 2001 + LATE_MS, WORK);
        assert!(matches!(back, Admission::Here { id, .. } if id == s));
    }

    /// Days of sessions, or a flood from someone with the token, must not use up
    /// the ids that guests share, nor the reserved names of the newest agents.
    #[test]
    fn ids_and_names_are_reused_not_used_up() {
        let a = Agents::default();
        let mut most = 0;
        for i in 0..(3 * MAX_AGENTS as u64) {
            let label = format!("a{i}");
            most = most.max(id(&a, &label, None, i));
            a.depart(&label, i);
        }
        assert_eq!(most as usize, MAX_AGENTS);
        assert!(a.is_agent_name(&format!("a{}", 3 * MAX_AGENTS - 1)));
        assert!(!a.is_agent_name("a0"));
        let s = a.0.lock();
        assert_eq!((s.agents.len(), s.names.len()), (MAX_AGENTS, MAX_AGENTS));
        assert!(s.families.is_empty());
    }

    #[test]
    fn a_forgotten_agents_family_is_forgotten_with_it() {
        let a = Agents::default();
        id(&a, "robot-ffff", None, 1);
        a.depart("robot-ffff", 2);
        assert!(a.is_agent_name("robot-1234"));
        for i in 0..MAX_AGENTS as u64 {
            let label = format!("a{i}");
            id(&a, &label, None, 10 + i);
            a.depart(&label, 10 + i);
        }
        assert!(!a.is_agent_name("robot-1234"));
        assert!(a.0.lock().families.is_empty());
    }

    /// People need room in the registry, whatever ingest reports.
    #[test]
    fn only_so_many_agents_are_present_at_once() {
        let a = Agents::default();
        for i in 0..MAX_PRESENT {
            id(&a, &format!("a{i}"), None, 1000);
        }
        assert_eq!(admit(&a, "one-more", None, 1000, START), Admission::Full);
        assert!(!a.is_agent_name("one-more"));
        id(&a, "a0", None, 1001);
        a.depart("a1", 1002);
        id(&a, "one-more", None, 1003);
        // The silent make room too.
        id(&a, "later", None, 1003 + STALE_MS);
    }
}
