//! A bounded, time-ordered log of presence events and revision markers.
//!
//! The timeline scrubber ("rewind 5 minutes", "replay") reads this log. It
//! asks which revision was current at time `t`, and how hot each node was at
//! that moment.

use std::collections::{HashMap, VecDeque};

use codescape_model::PresenceEvent;
use serde::{Deserialize, Serialize};

use crate::actors::ActorKind;
use crate::heat::{self, HeatField};

/// One logged item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Entry {
    /// Someone touched the graph.
    Presence(PresenceEvent),
    /// The graph moved to this revision.
    Revision(u64),
}

/// An [`Entry`] with the time it happened.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TimelineEntry {
    /// Unix milliseconds.
    pub ts_ms: u64,
    /// What happened.
    pub entry: Entry,
}

/// A bounded log of entries, kept sorted by timestamp. What agents and the graph did
/// is one part, what people did another, each with room of its own: neither can take
/// the other's. When a part is full, its oldest entry is evicted. Reading joins them.
///
/// ```
/// use codescape_collab::{TimelineLog, Entry};
/// let mut log = TimelineLog::new(100);
/// log.push(1_000, Entry::Revision(1));
/// log.push(5_000, Entry::Revision(2));
/// assert_eq!(log.revision_at(4_999), Some(1));
/// assert_eq!(log.revision_at(5_000), Some(2));
/// assert_eq!(log.revision_at(999), None);
/// ```
#[derive(Debug, Clone)]
pub struct TimelineLog {
    cap: usize,
    /// Agents' events and revision markers.
    work: VecDeque<TimelineEntry>,
    /// Everybody else's events.
    people: VecDeque<TimelineEntry>,
}

/// The entries of `part` with `from <= ts_ms <= to`.
fn between(
    part: &VecDeque<TimelineEntry>,
    from: u64,
    to: u64,
) -> impl Iterator<Item = &TimelineEntry> {
    let start = part.partition_point(|e| e.ts_ms < from);
    let end = part.partition_point(|e| e.ts_ms <= to);
    part.range(start..end)
}

impl TimelineLog {
    /// An empty log holding at most `cap` entries (at least one) in each part.
    pub fn new(cap: usize) -> Self {
        let cap = cap.max(1);
        Self {
            cap,
            work: VecDeque::with_capacity(cap.min(4096)),
            people: VecDeque::new(),
        }
    }

    /// Append an entry. An out-of-order timestamp is inserted at its sorted
    /// position, after any entries with the same timestamp. If that pushes
    /// its part over capacity, the oldest entry there is evicted, which can be
    /// the one just inserted.
    pub fn push(&mut self, ts_ms: u64, entry: Entry) {
        let part = match &entry {
            Entry::Presence(ev) if ActorKind::from_wire(&ev.actor_kind) != ActorKind::Agent => {
                &mut self.people
            }
            _ => &mut self.work,
        };
        let at = part.partition_point(|e| e.ts_ms <= ts_ms);
        part.insert(at, TimelineEntry { ts_ms, entry });
        while part.len() > self.cap {
            part.pop_front();
        }
    }

    /// Append a presence event at its own `ts_ms`.
    pub fn push_presence(&mut self, ev: PresenceEvent) {
        self.push(ev.ts_ms, Entry::Presence(ev));
    }

    /// Append a revision marker.
    pub fn push_revision(&mut self, ts_ms: u64, revision: u64) {
        self.push(ts_ms, Entry::Revision(revision));
    }

    /// Entries with `from <= ts_ms <= to`, oldest first. Empty when `from > to`.
    pub fn window(&self, from: u64, to: u64) -> Vec<&TimelineEntry> {
        if from > to {
            return Vec::new();
        }
        let mut all: Vec<_> = between(&self.work, from, to)
            .chain(between(&self.people, from, to))
            .collect();
        // Two sorted runs, which this sort merges.
        all.sort_by_key(|e| e.ts_ms);
        all
    }

    /// Per-node heat as it was at `t`. This replays every logged presence
    /// event at or before `t` with the same intensities, decay and clamp as
    /// [`ActorRegistry::heat`](crate::ActorRegistry::heat), and returns only
    /// nodes above [`heat::FLOOR`]. Node `0` is skipped.
    pub fn heat_at(&self, t: u64, half_life_ms: u64) -> HashMap<u32, f32> {
        let mut field = HeatField::new(half_life_ms);
        for e in self.window(0, t) {
            if let Entry::Presence(ev) = &e.entry {
                let amount = heat::intensity(ev.kind);
                for &n in ev.node_ids.iter().filter(|&&n| n != 0) {
                    field.add(n, amount, e.ts_ms);
                }
            }
        }
        field.snapshot(t)
    }

    /// The latest revision marker at or before `t`.
    pub fn revision_at(&self, t: u64) -> Option<u64> {
        let end = self.work.partition_point(|e| e.ts_ms <= t);
        self.work.range(..end).rev().find_map(|e| match e.entry {
            Entry::Revision(r) => Some(r),
            Entry::Presence(_) => None,
        })
    }

    /// The first and last timestamps, if the log is not empty.
    pub fn span(&self) -> Option<(u64, u64)> {
        let parts = || [&self.work, &self.people].into_iter();
        let first = parts().filter_map(|p| p.front()).map(|e| e.ts_ms).min()?;
        let last = parts().filter_map(|p| p.back()).map(|e| e.ts_ms).max()?;
        Some((first, last))
    }

    /// Every entry, oldest first.
    pub fn iter(&self) -> impl Iterator<Item = &TimelineEntry> {
        self.window(0, u64::MAX).into_iter()
    }

    /// Number of entries.
    pub fn len(&self) -> usize {
        self.work.len() + self.people.len()
    }

    /// `true` when the log holds nothing.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Maximum number of entries in each part.
    pub fn capacity(&self) -> usize {
        self.cap
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codescape_model::PresenceKind;

    fn ev(kind: PresenceKind, nodes: &[u32], ts: u64) -> PresenceEvent {
        PresenceEvent {
            actor: 1,
            actor_label: "a".into(),
            actor_number: None,
            actor_kind: "agent".into(),
            kind,
            node_ids: nodes.to_vec(),
            paths: vec![],
            text: None,
            ts_ms: ts,
            agent: None,
        }
    }

    #[test]
    fn ring_evicts_oldest_and_sorts_late_arrivals() {
        let mut log = TimelineLog::new(3);
        log.push_revision(10, 1);
        log.push_revision(30, 3);
        log.push_revision(20, 2);
        assert_eq!(
            log.iter().map(|e| e.ts_ms).collect::<Vec<_>>(),
            vec![10, 20, 30]
        );
        log.push_revision(40, 4);
        assert_eq!(log.span(), Some((20, 40)));
        log.push_revision(5, 0);
        assert_eq!(log.span(), Some((20, 40)), "too old for a full ring");
        assert_eq!(log.len(), 3);
        assert_eq!(log.capacity(), 3);
        assert_eq!(TimelineLog::new(0).capacity(), 1);
    }

    #[test]
    fn window_is_inclusive() {
        let mut log = TimelineLog::new(10);
        for t in [10, 20, 20, 30, 40] {
            log.push_revision(t, t);
        }
        let ts = |w: Vec<&TimelineEntry>| w.iter().map(|e| e.ts_ms).collect::<Vec<_>>();
        assert_eq!(ts(log.window(20, 30)), vec![20, 20, 30]);
        assert_eq!(ts(log.window(0, 9)), Vec::<u64>::new());
        assert_eq!(ts(log.window(30, 20)), Vec::<u64>::new());
        assert_eq!(ts(log.window(0, u64::MAX)).len(), 5);
        assert!(TimelineLog::new(1).span().is_none());
        assert!(TimelineLog::new(1).is_empty());
    }

    #[test]
    fn heat_at_replays_decay() {
        let mut log = TimelineLog::new(100);
        log.push_presence(ev(PresenceKind::Update, &[1], 0));
        log.push_presence(ev(PresenceKind::Query, &[2, 0], 60_000));
        log.push_presence(ev(PresenceKind::Update, &[3], 120_000));
        log.push_revision(60_000, 9);
        let h = log.heat_at(60_000, heat::HALF_LIFE_MS);
        assert_eq!(h[&1], 0.5);
        assert_eq!(h[&2], 0.4);
        assert!(!h.contains_key(&3), "future events are ignored");
        assert!(!h.contains_key(&0));
        let h = log.heat_at(120_000, heat::HALF_LIFE_MS);
        assert_eq!(h[&1], 0.25);
        assert_eq!(h[&2], 0.2);
        assert_eq!(h[&3], 1.0);
        assert_eq!(log.revision_at(120_000), Some(9));
        assert_eq!(log.revision_at(59_999), None);
    }

    #[test]
    fn people_and_agents_each_have_room_of_their_own() {
        let person = |ts: u64| PresenceEvent {
            actor: 2,
            actor_kind: "human".into(),
            ..ev(PresenceKind::Focus, &[7], ts)
        };
        let mut log = TimelineLog::new(3);
        log.push_presence(person(1));
        log.push_revision(2, 1);
        log.push_presence(ev(PresenceKind::Update, &[1], 4));
        for ts in 3..20 {
            log.push_presence(person(ts));
        }
        let ts = |log: &TimelineLog| log.iter().map(|e| e.ts_ms).collect::<Vec<_>>();
        assert_eq!(ts(&log), [2, 4, 17, 18, 19]);
        assert_eq!((log.len(), log.span()), (5, Some((2, 19))));
        assert_eq!(log.revision_at(19), Some(1));
        assert_eq!(log.window(4, 17).len(), 2);
        assert!(log.heat_at(19, heat::HALF_LIFE_MS).contains_key(&1));
        for r in 30..40 {
            log.push_revision(r, r);
        }
        assert_eq!(ts(&log), [17, 18, 19, 37, 38, 39]);
    }

    /// Under its room the two parts answer as the one log did: the same entries in the
    /// same order of time; with equal times agents and revisions now come first.
    #[test]
    fn two_parts_answer_as_one_log_did_over_random_runs() {
        let mut x = 0x2545_F491_4F6C_DD1Du64;
        let mut next = move |n: u64| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x % n
        };
        for run in 0..400 {
            let mut log = TimelineLog::new(1_000);
            let mut old: Vec<TimelineEntry> = vec![];
            for i in 0..next(200) {
                let ts = next(20);
                let entry = match next(3) {
                    0 => Entry::Revision(i),
                    k => Entry::Presence(PresenceEvent {
                        actor: i as u32,
                        actor_kind: if k == 1 { "human" } else { "agent" }.into(),
                        ..ev(PresenceKind::Focus, &[i as u32 + 1], ts)
                    }),
                };
                log.push(ts, entry.clone());
                let at = old.partition_point(|e| e.ts_ms <= ts);
                old.insert(at, TimelineEntry { ts_ms: ts, entry });
            }
            let (from, to) = (next(22), next(22));
            let was: Vec<&TimelineEntry> = old
                .iter()
                .filter(|e| e.ts_ms >= from && e.ts_ms <= to)
                .collect();
            let is = log.window(from, to);
            assert_eq!(is.len(), was.len(), "run {run}");
            let person = |e: &TimelineEntry| matches!(&e.entry, Entry::Presence(p) if p.actor_kind == "human");
            let mut expected = was.clone();
            expected.sort_by_key(|e| (e.ts_ms, person(e)));
            assert_eq!(is, expected, "run {run}");
            assert_eq!(log.len(), old.len());
            assert_eq!(
                log.span(),
                old.first().map(|a| (a.ts_ms, old.last().unwrap().ts_ms))
            );
            let t = next(22);
            let revision = old
                .iter()
                .rev()
                .filter(|e| e.ts_ms <= t)
                .find_map(|e| match e.entry {
                    Entry::Revision(r) => Some(r),
                    Entry::Presence(_) => None,
                });
            assert_eq!(log.revision_at(t), revision, "run {run}");
        }
    }
}
