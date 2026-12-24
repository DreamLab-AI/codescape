//! The agents the token-protected ingest listener has reported, and which of them
//! are still here. An actor is of the `agent` kind because it came that way and for
//! no other reason; its name says nothing.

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
    /// The label as it is read.
    read: String,
}

impl Entry {
    fn here(&self, now_ms: u64) -> bool {
        self.departed_ms.is_none() && now_ms.saturating_sub(self.last_ms) < STALE_MS
    }
}

#[derive(Debug, Default)]
struct Inner {
    agents: HashMap<String, Entry>,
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
        self.agents.remove(&label).map(|a| a.id)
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
    /// Whether `name` is plainly that of an agent: it reads as one that is here, or
    /// is `claude-` and a session number. A courtesy against mix-ups: other names
    /// that suggest an agent are taken, and shown as a person's.
    pub fn is_agent_name(&self, name: &str, now_ms: u64) -> bool {
        let read = names::as_read(name);
        let s = self.0.lock();
        names::is_plain_session(name) || s.agents.values().any(|a| a.here(now_ms) && a.read == read)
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
            s.agents.insert(
                label.to_owned(),
                Entry {
                    id,
                    parent: None,
                    last_ms: ts,
                    departed_ms: None,
                    read: names::as_read(label),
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
    fn only_a_plain_agents_name_is_kept_from_people() {
        let a = Agents::default();
        id(&a, "robo-7b2c", None, 1000);
        for n in ["robo-7b2c", "Robo 7b2c", "r\u{43e}bo-7b2c", "claude-3f9a"] {
            assert!(a.is_agent_name(n, 1001), "{n}");
        }
        for n in ["robo-7b2d", "Dr. robo-7b2c", "Claude", "my claude-3f9a"] {
            assert!(!a.is_agent_name(n, 1001), "{n}");
        }
        a.depart("robo-7b2c", 1002);
        assert!(!a.is_agent_name("robo-7b2c", 1003));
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

    /// Days of sessions, or a flood from someone with the token, must not use up ids.
    #[test]
    fn ids_are_reused_not_used_up() {
        let a = Agents::default();
        let mut most = 0;
        for i in 0..(3 * MAX_AGENTS as u64) {
            let label = format!("a{i}");
            most = most.max(id(&a, &label, None, i));
            a.depart(&label, i);
        }
        assert_eq!(most as usize, MAX_AGENTS);
        assert_eq!(a.0.lock().agents.len(), MAX_AGENTS);
    }

    /// People need room in the registry, whatever ingest reports.
    #[test]
    fn only_so_many_agents_are_present_at_once() {
        let a = Agents::default();
        for i in 0..MAX_PRESENT {
            id(&a, &format!("a{i}"), None, 1000);
        }
        assert_eq!(admit(&a, "one-more", None, 1000, START), Admission::Full);
        id(&a, "a0", None, 1001);
        a.depart("a1", 1002);
        id(&a, "one-more", None, 1003);
        // The silent make room too.
        id(&a, "later", None, 1003 + STALE_MS);
    }
}
