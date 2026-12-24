//! Who the people on this server are.
//!
//! A person is a browser: every page of it, their reloads and their voice carry the
//! same random token ([`Browser`]), so they are one actor. It is not a sign-in. It
//! says "the same browser as before" and nothing about whose. A connection without
//! one is a person of its own. No name makes anybody somebody else: people whose
//! names read alike all keep them, and are told apart by a number the server adds.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::sync::Arc;

use parking_lot::Mutex;
use sha2::{Digest, Sha256};

use crate::names::as_read;

/// Browsers remembered. The longest gone make way.
pub const MAX_KNOWN: usize = 4096;
/// Somebody who left this recently still has their number.
pub const KEEP_NUMBER_MS: u64 = 10 * 60 * 1000;

/// What a browser is recognised by: a digest, so that the token itself is kept nowhere.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct Browser {
    digest: [u8; 32],
    /// Whether it can come back; if not, it is forgotten when it leaves.
    returns: bool,
}

impl fmt::Debug for Browser {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Browser(..)")
    }
}

impl Browser {
    /// From the token a page sends: 32 lower-case hex digits, or it is none.
    pub fn from_token(token: &str) -> Option<Self> {
        let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
        (token.len() == 32 && token.bytes().all(hex)).then(|| Self::digest("token", token, true))
    }

    /// The key an XR client claims, which is XR's own way of saying who is who.
    pub fn from_xr_key(key: &str) -> Self {
        Self::digest("xr", key, true)
    }

    /// From the random key that the sockets of one page share: enough for an older
    /// page, which sends no token, to be one person with its voice.
    pub fn from_session(key: &str) -> Self {
        Self::digest("session", key, false)
    }

    fn digest(what: &str, value: &str, returns: bool) -> Self {
        Self {
            digest: Sha256::digest(format!("{what}:{value}")).into(),
            returns,
        }
    }
}

/// A person, as everybody may see them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Who {
    /// Actor id.
    pub id: u32,
    /// The name they chose.
    pub name: String,
    /// The server's number for one of several whose names read alike; the first has none.
    pub number: Option<u32>,
}

#[derive(Debug)]
struct Person {
    who: Who,
    key: String,
    browser: Option<Browser>,
    connections: usize,
    left_ms: u64,
}

#[derive(Debug, Default)]
struct Inner {
    /// By slot, from which their ids are made: the how-manieth person they are.
    known: BTreeMap<u32, Person>,
    /// Slots given out. One is never given again: whoever keeps the past keeps it by
    /// id, and it must not become another's.
    given: u32,
    browsers: HashMap<Browser, u32>,
}

impl Inner {
    /// The lowest number free among those who read like `key`, `own` if that is.
    fn number(&self, slot: u32, key: &str, own: Option<u32>, now_ms: u64) -> Option<u32> {
        let taken: HashSet<u32> = self
            .known
            .iter()
            .filter(|(&s, p)| {
                s != slot
                    && p.key == key
                    && (p.connections > 0 || now_ms.saturating_sub(p.left_ms) < KEEP_NUMBER_MS)
            })
            .map(|(_, p)| p.who.number.unwrap_or(1))
            .collect();
        own.into_iter()
            .chain(1..)
            .find(|n| !taken.contains(n))
            .filter(|&n| n > 1)
    }

    fn call(&mut self, slot: u32, name: String, now_ms: u64) {
        let key = as_read(&name);
        let own = self
            .known
            .get(&slot)
            .filter(|p| p.key == key)
            .map(|p| p.who.number.unwrap_or(1));
        let number = self.number(slot, &key, own, now_ms);
        if let Some(p) = self.known.get_mut(&slot) {
            p.who.name = name;
            p.who.number = number;
            p.key = key;
        }
    }

    fn forget(&mut self, slot: u32) {
        if let Some(b) = self.known.remove(&slot).and_then(|p| p.browser) {
            self.browsers.remove(&b);
        }
    }
}

/// Everybody known to this server, over all its repositories.
#[derive(Debug, Default)]
pub struct People(Mutex<Inner>);

/// One connection of a person, until it is dropped.
#[derive(Debug)]
pub struct Member {
    people: Arc<People>,
    slot: u32,
    id: u32,
}

impl People {
    /// Whether `browser` has a connection now.
    pub fn is_here(&self, browser: Option<&Browser>) -> bool {
        let s = self.0.lock();
        browser
            .and_then(|b| s.browsers.get(b))
            .and_then(|slot| s.known.get(slot))
            .is_some_and(|p| p.connections > 0)
    }

    /// A connection from `browser`, or from nobody known. Somebody who is here
    /// already keeps the name they have now: the page may only be behind. `id_of`
    /// makes an actor id of a slot.
    pub fn join(
        self: &Arc<Self>,
        browser: Option<Browser>,
        name: String,
        now_ms: u64,
        id_of: impl Fn(u32) -> Option<u32>,
    ) -> Option<Member> {
        let mut s = self.0.lock();
        let known = browser.as_ref().and_then(|b| s.browsers.get(b)).copied();
        let slot = match known {
            Some(slot) => slot,
            None => {
                if s.known.len() >= MAX_KNOWN {
                    let longest = s.known.iter().filter(|(_, p)| p.connections == 0);
                    let gone = longest.min_by_key(|(_, p)| p.left_ms).map(|(&n, _)| n);
                    if let Some(gone) = gone {
                        s.forget(gone);
                    }
                }
                let slot = s.given;
                let who = Who {
                    id: id_of(slot)?,
                    name: String::new(),
                    number: None,
                };
                s.given += 1;
                if let Some(b) = browser {
                    s.browsers.insert(b, slot);
                }
                s.known.insert(
                    slot,
                    Person {
                        who,
                        key: String::new(),
                        browser,
                        connections: 0,
                        left_ms: 0,
                    },
                );
                slot
            }
        };
        if s.known.get(&slot)?.connections == 0 {
            s.call(slot, name, now_ms);
        }
        let p = s.known.get_mut(&slot)?;
        p.connections += 1;
        Some(Member {
            people: self.clone(),
            slot,
            id: p.who.id,
        })
    }
}

impl Member {
    /// Their actor id, the same for as long as the browser is remembered.
    pub fn id(&self) -> u32 {
        self.id
    }

    /// Who they are now: another page of theirs may have changed the name.
    pub fn who(&self) -> Who {
        let s = self.people.0.lock();
        s.known.get(&self.slot).map_or_else(
            || Who {
                id: self.id,
                name: String::new(),
                number: None,
            },
            |p| p.who.clone(),
        )
    }

    /// Take a new name, in every page and in voice.
    pub fn rename(&self, name: String, now_ms: u64) -> Who {
        self.people.0.lock().call(self.slot, name, now_ms);
        self.who()
    }

    fn leave(&self, now_ms: u64) {
        let mut s = self.people.0.lock();
        let Some(p) = s.known.get_mut(&self.slot) else {
            return;
        };
        p.connections -= 1;
        p.left_ms = now_ms;
        // Without a token nobody can come back as them.
        if p.connections == 0 && !p.browser.is_some_and(|b| b.returns) {
            s.forget(self.slot);
        }
    }
}

impl Drop for Member {
    fn drop(&mut self) {
        self.leave(crate::now_ms());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(n: u32) -> Option<Browser> {
        Browser::from_token(&format!("{n:032x}"))
    }

    fn seen(m: &Member) -> (String, Option<u32>) {
        let w = m.who();
        (w.name, w.number)
    }

    #[test]
    fn two_anns_both_keep_the_name_and_their_numbers() {
        let people = Arc::new(People::default());
        let now = crate::now_ms();
        let join = |t, name: &str| people.join(t, name.into(), now, Some).unwrap();
        let ann = join(token(1), "Ann");
        let other = join(token(2), "ann.");
        let stranger = join(None, "Аnn");
        assert_eq!(seen(&ann), ("Ann".into(), None));
        assert_eq!(seen(&other), ("ann.".into(), Some(2)));
        assert_eq!(seen(&stranger), ("Аnn".into(), Some(3)));
        assert!(ann.id() != other.id() && other.id() != stranger.id());

        // Another window is the same person, under the name they have now.
        let window = join(token(1), "Bea");
        assert_eq!((window.id(), seen(&window)), (ann.id(), seen(&ann)));

        // Gone and back: the same actor and number, whoever came meanwhile.
        let id = ann.id();
        drop((ann, window));
        let third = join(token(3), "Ann");
        assert_eq!(seen(&third).1, Some(4));
        let back = join(token(1), "Ann");
        assert_eq!((back.id(), seen(&back)), (id, ("Ann".into(), None)));

        // A new name is judged afresh, and shows wherever they are.
        let voice = join(token(2), "");
        assert_eq!(other.rename("Bob".into(), now).number, None);
        assert_eq!(seen(&voice), ("Bob".into(), None));
        assert_eq!(voice.rename("Ann".into(), now).number, Some(2));
    }

    #[test]
    fn a_number_is_free_again_some_time_after_its_owner_left() {
        let people = Arc::new(People::default());
        let now = crate::now_ms();
        drop(people.join(token(1), "Ann".into(), now, Some));
        let soon = people.join(None, "Ann".into(), now, Some).unwrap();
        assert_eq!(seen(&soon).1, Some(2));
        let later = now + 2 * KEEP_NUMBER_MS;
        let late = people.join(None, "Ann".into(), later, Some).unwrap();
        assert_eq!(seen(&late).1, None);
    }

    #[test]
    fn strangers_cannot_use_up_the_places() {
        let people = Arc::new(People::default());
        let here = people.join(token(0), "Ann".into(), 1, Some).unwrap();
        for n in 1..=MAX_KNOWN as u32 + 50 {
            let m = people.join(token(n), format!("n{n}"), 1, Some).unwrap();
            assert_eq!(m.id(), n, "never somebody else's");
            m.leave(u64::from(n));
            std::mem::forget(m);
        }
        // Forgotten, so somebody new: not whoever has come meanwhile.
        let back = people.join(token(1), "n1".into(), 1, Some).unwrap();
        assert_eq!(back.id(), MAX_KNOWN as u32 + 51);
        let s = people.0.lock();
        assert_eq!((s.known.len(), s.browsers.len()), (MAX_KNOWN, MAX_KNOWN));
        assert!(s.known.values().any(|p| p.who.id == here.id()));
        assert!(!s.browsers.contains_key(&token(2).unwrap()), "longest gone");
    }

    #[test]
    fn a_token_has_one_shape_and_is_never_printed() {
        let raw = "0123456789abcdef0123456789abcdef";
        let b = Browser::from_token(raw).unwrap();
        assert_eq!(format!("{b:?}"), "Browser(..)");
        for bad in ["", "ann", &raw[1..], &raw.to_uppercase(), &raw.repeat(2)] {
            assert_eq!(Browser::from_token(bad), None, "{bad}");
        }
        assert_ne!(Some(Browser::from_xr_key(raw)), Browser::from_token(raw));
    }

    /// Without a token nothing is kept: nobody can come back as them.
    #[test]
    fn nothing_is_kept_of_somebody_without_a_token() {
        let people = Arc::new(People::default());
        drop(people.join(None, "Ann".into(), crate::now_ms(), Some));
        let page = Some(Browser::from_session("0123456789abcdef"));
        let events = people.join(page, "Ann".into(), 1, Some).unwrap();
        let voice = people.join(page, "Ann".into(), 1, Some).unwrap();
        assert_eq!((events.id(), voice.id()), (1, 1), "a page and its voice");
        drop((events, voice));
        assert!(people.0.lock().known.is_empty());
    }

    #[test]
    fn a_returning_person_keeps_their_number_though_a_lower_one_is_free() {
        let people = Arc::new(People::default());
        let now = crate::now_ms();
        let first = people.join(token(1), "Ann".into(), now, Some).unwrap();
        let second = people.join(token(2), "Ann".into(), now, Some).unwrap();
        drop((first, second));
        // The first has been gone for longer than a number is held.
        people.0.lock().known.get_mut(&0).unwrap().left_ms = 0;
        let back = people.join(token(2), "Ann".into(), now, Some).unwrap();
        assert_eq!(seen(&back).1, Some(2));
    }
}
