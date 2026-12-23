//! Which names belong to agents, and which of them are still here.
//!
//! Only the token-protected ingest listener registers a name. Network clients
//! are refused those names and the `agent` kind, so what a browser shows as an
//! agent came through ingest.

use std::collections::{HashMap, HashSet};

use parking_lot::Mutex;

/// Most sessions and subagents remembered; the longest quiet are dropped first.
const MAX_AGENTS: usize = 4096;
/// Most names kept reserved.
const MAX_NAMES: usize = 1 << 16;

/// A name as compared: case, spacing and invisible characters do not make
/// two names different to a person reading them.
fn plain_name(name: &str) -> String {
    name.chars()
        .filter(|&c| {
            !(c.is_whitespace()
                || c.is_control()
                || matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}'))
        })
        .flat_map(char::to_lowercase)
        .collect()
}

#[derive(Debug)]
struct Entry {
    id: u32,
    parent: Option<String>,
    last_ms: u64,
    departed_ms: Option<u64>,
}

#[derive(Debug, Default)]
struct Inner {
    agents: HashMap<String, Entry>,
    names: HashSet<String>,
    last_activity_ms: Option<u64>,
}

/// The agents ingest has reported since boot.
#[derive(Debug, Default)]
pub struct Agents(Mutex<Inner>);

impl Agents {
    /// Whether `name` reads as an agent's.
    pub fn is_agent_name(&self, name: &str) -> bool {
        self.0.lock().names.contains(&plain_name(name))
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

    /// Whether this actor id is an agent that has not left.
    pub fn is_present(&self, id: u32) -> bool {
        self.0
            .lock()
            .agents
            .values()
            .any(|a| a.id == id && a.departed_ms.is_none())
    }

    /// Register an event from `label` at `ts`. `false` when it is older than
    /// the departure of the agent or its parent: hooks run in the background and
    /// can arrive out of order.
    pub fn admit(&self, label: &str, id: u32, parent: Option<&str>, ts: u64) -> bool {
        let mut s = self.0.lock();
        let gone_since = |s: &Inner, l: &str| s.agents.get(l).and_then(|a| a.departed_ms);
        if gone_since(&s, label).is_some_and(|d| ts <= d)
            || parent
                .and_then(|p| gone_since(&s, p))
                .is_some_and(|d| ts <= d)
        {
            return false;
        }
        if s.names.len() < MAX_NAMES {
            s.names.insert(plain_name(label));
        }
        if !s.agents.contains_key(label) && s.agents.len() >= MAX_AGENTS {
            let oldest = s
                .agents
                .iter()
                .min_by_key(|(_, a)| (a.departed_ms.is_none(), a.last_ms))
                .map(|(l, _)| l.clone());
            if let Some(l) = oldest {
                s.agents.remove(&l);
            }
        }
        let a = s.agents.entry(label.to_owned()).or_insert(Entry {
            id,
            parent: None,
            last_ms: ts,
            departed_ms: None,
        });
        a.id = id;
        a.parent = parent.map(str::to_owned);
        a.last_ms = a.last_ms.max(ts);
        a.departed_ms = None;
        true
    }

    /// Mark `label` and its subagents as gone at `ts`; returns those that were
    /// here, as `(label, id, parent)`. An unknown name is nobody.
    pub fn depart(&self, label: &str, ts: u64) -> Vec<(String, u32, Option<String>)> {
        let mut s = self.0.lock();
        let mut gone = Vec::new();
        for (l, a) in &mut s.agents {
            let theirs = l == label || a.parent.as_deref() == Some(label);
            if theirs && a.departed_ms.is_none() {
                a.departed_ms = Some(ts);
                gone.push((l.clone(), a.id, a.parent.clone()));
            }
        }
        gone.sort();
        gone
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_compared_as_read() {
        let a = Agents::default();
        assert!(a.admit("claude-1f", 1, None, 10));
        for n in ["claude-1f", " CLAUDE-1F ", "claude\u{200b}-1f"] {
            assert!(a.is_agent_name(n), "{n:?}");
        }
        assert!(!a.is_agent_name("claude-1"));
    }

    #[test]
    fn departure_takes_subagents_and_outlasts_late_events() {
        let a = Agents::default();
        a.admit("s", 1, None, 10);
        a.admit("s/x", 2, Some("s"), 11);
        a.admit("t", 3, None, 11);
        assert!(a.depart("nobody", 20).is_empty());
        let gone: Vec<u32> = a.depart("s", 20).into_iter().map(|g| g.1).collect();
        assert_eq!(gone, [1, 2]);
        assert!(a.depart("s", 21).is_empty(), "only once");
        assert!(!a.admit("s/x", 2, Some("s"), 15), "late event from before");
        assert!(!a.admit("s/y", 4, Some("s"), 19), "never seen, parent gone");
        assert!(!a.is_present(1) && a.is_present(3));
        assert!(a.admit("s", 1, None, 30), "resumed");
        assert!(a.is_present(1));
        assert!(a.is_agent_name("s/x"), "still reserved");
    }

    #[test]
    fn the_table_is_bounded() {
        let a = Agents::default();
        for i in 0..(MAX_AGENTS as u64 + 10) {
            a.admit(&format!("a{i}"), i as u32, None, i);
        }
        assert_eq!(a.0.lock().agents.len(), MAX_AGENTS);
        assert!(!a.is_present(0));
    }
}
