//! What a person may be called. There is no sign-in, so a name is text from a
//! stranger that everybody else sees: it is made short, plain and visible, and
//! it may read neither as an agent's nor as that of somebody else who is here.
//!
//! Every door (events, a rename, voice, XR) goes through [`People::take`], which
//! cleans first and judges only what is left. What a character is, and what it is
//! mistaken for, comes from the Unicode tables of `unicode-normalization`,
//! `unicode-properties` and `unicode-security`.

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory, UnicodeGeneralCategory};
use unicode_security::confusable_detection::skeleton;
use unicode_security::general_security_profile::IdentifierType;
use unicode_security::GeneralSecurityProfile;

/// Longest name, in characters. The client cuts to the same length.
pub const MAX_NAME_CHARS: usize = 40;
/// Characters read of what was sent; the rest cannot matter.
const MAX_RAW_CHARS: usize = 512;
/// Most combining marks in a row: enough for any language, too few to draw over
/// the lines above and below.
const MAX_MARKS: usize = 2;
/// Shortest session number in an agent's label.
const SESSION_CHARS: usize = 4;
/// What the hook calls Claude Code's agents unless told otherwise. Theirs before
/// the first has been heard of.
const DEFAULT_AGENT: &str = "claude";
/// What the server calls somebody who brings no usable name, with a number.
pub const GIVEN: [&str; 2] = ["guest", "voice"];

/// What a character may be in a name.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    Letter,
    Mark,
    Space,
    Other,
}

fn part(c: char) -> Option<Part> {
    if c.is_whitespace() {
        return Some(Part::Space);
    }
    if "-_.'\u{2019}".contains(c) {
        return Some(Part::Other);
    }
    // Drawn as nothing, whatever its category: a Hangul filler is a letter.
    if matches!(
        c.identifier_type(),
        Some(
            IdentifierType::Default_Ignorable
                | IdentifierType::Not_Character
                | IdentifierType::Deprecated
        )
    ) {
        return None;
    }
    use GeneralCategory as G;
    match c.general_category() {
        G::UppercaseLetter
        | G::LowercaseLetter
        | G::TitlecaseLetter
        | G::ModifierLetter
        | G::OtherLetter
        | G::DecimalNumber => Some(Part::Letter),
        G::NonspacingMark | G::SpacingMark => Some(Part::Mark),
        _ => None,
    }
}

/// `raw` as it may be shown: normalised (NFKC), then letters and digits of any
/// script with their marks, single spaces and `-_.'`, at most [`MAX_NAME_CHARS`]
/// of them. `None` when no letter or digit is left.
pub fn clean(raw: &str) -> Option<String> {
    let mut out = String::new();
    let (mut count, mut marks) = (0, 0);
    // What the last character kept was; a mark needs a letter to sit on.
    let mut last = Part::Space;
    for c in raw.chars().take(MAX_RAW_CHARS).nfkc() {
        let Some(p) = part(c) else { continue };
        match p {
            Part::Mark if !matches!(last, Part::Letter | Part::Mark) || marks == MAX_MARKS => {
                continue
            }
            Part::Space if last == Part::Space => continue,
            Part::Mark => marks += 1,
            _ => marks = 0,
        }
        if count == MAX_NAME_CHARS {
            break;
        }
        out.push(if p == Part::Space { ' ' } else { c });
        last = p;
        count += 1;
    }
    // What was left out may have stood between a letter and its mark.
    let name = out.trim().nfkc().collect::<String>();
    name.chars()
        .any(|c| part(c) == Some(Part::Letter))
        .then_some(name)
}

/// `name` as it is read rather than spelt: two names with the same key are taken
/// for each other. The confusable skeleton of Unicode TS 39, on which case,
/// spacing, punctuation and marks make no difference either.
pub fn as_read(name: &str) -> String {
    let lower = |s: String| s.chars().flat_map(char::to_lowercase).collect::<String>();
    // Once for the capitals as they look, and once for what they are in small.
    let once = lower(skeleton(name).collect());
    let key: String = lower(skeleton(&once).collect())
        .chars()
        .filter(|c| c.is_alphanumeric())
        // A capital I looks like a small l, so the small i has to go with them.
        .map(|c| if c == 'i' { 'l' } else { c })
        .collect();
    if key.is_empty() {
        name.to_owned()
    } else {
        key
    }
}

/// The part of an agent's label that its fellows share: `claude` of `claude-3f9a`.
pub fn family(label: &str) -> Option<String> {
    let session = label.split('/').next().unwrap_or(label);
    let (family, _) = session.rsplit_once('-')?;
    family
        .chars()
        .any(char::is_alphanumeric)
        .then(|| as_read(family))
}

/// `name` cut at every character: what stands before the cut, as it is read, the
/// punctuation there, and the word that follows.
fn cuts(name: &str) -> impl Iterator<Item = (String, &str, &str)> {
    name.char_indices().skip(1).filter_map(|(at, _)| {
        let (stem, rest) = name.split_at(at);
        let word_at = rest.find(char::is_alphanumeric)?;
        let (gap, rest) = rest.split_at(word_at);
        let end = rest
            .find(|c: char| !c.is_alphanumeric())
            .unwrap_or(rest.len());
        Some((as_read(stem), gap, &rest[..end]))
    })
}

/// Whether `name` is made like an agent's label, a family that `known` accepts and
/// a session number (`claude-3f9a`), whatever follows. "Claude" and "Claude Adele"
/// are people.
pub fn like_a_session(name: &str, known: impl Fn(&str) -> bool) -> bool {
    // Letters that pass for digits count as such only beside a digit.
    let hex = |c: char| {
        c.is_ascii_hexdigit()
            || c.is_numeric()
            || matches!(as_read(c.encode_utf8(&mut [0; 4])).as_str(), "o" | "l")
    };
    cuts(name).any(|(stem, gap, word)| {
        let run: Vec<char> = word.chars().take_while(|&c| hex(c)).collect();
        let numbered = run.len() >= SESSION_CHARS
            && (run.iter().any(|c| c.is_numeric())
                || (gap.contains('-') && word.chars().all(|c| c.is_ascii_hexdigit())));
        numbered && (stem == DEFAULT_AGENT || known(&stem))
    })
}

/// Whether the server made up `label` (`guest-7`).
pub fn is_given(label: &str) -> bool {
    label.split_once('-').is_some_and(|(kind, n)| {
        GIVEN.contains(&kind) && !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())
    })
}

/// Whether `name` could be taken for one of those.
fn like_a_given(name: &str) -> bool {
    cuts(name).any(|(stem, _, word)| {
        GIVEN.iter().any(|g| stem == as_read(g)) && word.chars().all(char::is_numeric)
    })
}

/// Why a name was not given.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Refusal {
    /// Nothing of it can be shown.
    #[error("a name needs a letter or a digit")]
    Empty,
    /// It reads as an agent's.
    #[error("that name or kind belongs to an agent; agents join only through the activity feed")]
    Agent,
    /// It reads as one the server hands out.
    #[error("names like guest-1 are given out by the server; choose another")]
    Given,
    /// It reads as the name of somebody here, spelt otherwise.
    #[error("that name looks like {0}, who is here; choose one that is easier to tell apart")]
    Taken(String),
}

/// The names in use on this server, over every repository and kind of socket: by
/// how they are read, each spelling with the page or connection that holds it.
#[derive(Debug, Default)]
pub struct People(Mutex<HashMap<String, Vec<(String, String)>>>);

/// A name in use, free again when it is dropped.
#[derive(Debug)]
pub struct Named {
    people: Arc<People>,
    name: String,
    page: String,
}

impl Named {
    /// The name, as everybody sees it.
    pub fn as_str(&self) -> &str {
        &self.name
    }
}

impl Drop for Named {
    fn drop(&mut self) {
        let mut used = self.people.0.lock();
        let key = as_read(&self.name);
        if let Some(holders) = used.get_mut(&key) {
            if let Some(k) = holders
                .iter()
                .position(|(name, page)| *name == self.name && *page == self.page)
            {
                holders.swap_remove(k);
            }
            if holders.is_empty() {
                used.remove(&key);
            }
        }
    }
}

impl People {
    /// The one way to a name of one's own choosing: clean `raw`, then refuse what
    /// reads as an agent's, as one the server gives out (unless `page` has it
    /// already), or as that of somebody here who spells it otherwise. The same
    /// spelling is taken for the same person: another window, or a connection that
    /// has not been missed yet. `page` is what a page's sockets have in common.
    pub fn take(
        self: &Arc<Self>,
        raw: &str,
        page: &str,
        is_agent: impl Fn(&str) -> bool,
    ) -> Result<Named, Refusal> {
        let name = clean(raw).ok_or(Refusal::Empty)?;
        if is_agent(&name) {
            return Err(Refusal::Agent);
        }
        if like_a_given(&name) && !self.holds(&name, page) {
            return Err(Refusal::Given);
        }
        self.give(name, page)
    }

    fn holds(&self, name: &str, page: &str) -> bool {
        self.0
            .lock()
            .get(&as_read(name))
            .is_some_and(|h| h.iter().any(|(n, p)| n == name && p == page))
    }

    /// Take a name nobody chose, which only somebody else's likeness can prevent.
    pub fn give(self: &Arc<Self>, name: String, page: &str) -> Result<Named, Refusal> {
        let mut used = self.0.lock();
        let holders = used.entry(as_read(&name)).or_default();
        if let Some((other, _)) = holders.iter().find(|(n, p)| *n != name && p != page) {
            return Err(Refusal::Taken(other.clone()));
        }
        holders.push((name.clone(), page.to_owned()));
        drop(used);
        Ok(Named {
            people: self.clone(),
            name,
            page: page.to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_short_plain_and_visible() {
        for (raw, want) in [
            ("  Ann   B ", Some("Ann B")),
            ("O'Brien-Smith_2.0", Some("O'Brien-Smith_2.0")),
            ("Zoe\u{308}", Some("Zoë")),
            ("李雷", Some("李雷")),
            ("हिन्दी", Some("हिन्दी")),
            ("ᏣᎳᎩ", Some("ᏣᎳᎩ")),
            ("<b onclick=x>Eve</b>", Some("b onclickxEveb")),
            ("a\nb\u{0}\u{7}c", Some("a bc")),
            ("\u{202e}nimda", Some("nimda")),
            ("a\u{200b}\u{2066}\u{feff}b\u{ad}", Some("ab")),
            // Marks and letters that are drawn as nothing.
            ("a\u{34f}b\u{17b4}\u{fe0f}\u{180b}", Some("ab")),
            ("\u{3164}\u{ffa0}\u{115f}\u{1160}", None),
            // Other shapes of plain letters become the plain ones.
            ("\u{1d41a}\u{ff42}\u{24d2}\u{217d}", Some("abcc")),
            // A currency sign, a svasti, unassigned, private, an enclosing mark.
            ("a\u{e3f}\u{fd5}\u{9ff}\u{e000}\u{20dd}\u{1f600}", Some("a")),
            ("--- ''", None),
            ("\u{301}\u{301}", None),
            ("", None),
        ] {
            assert_eq!(clean(raw).as_deref(), want, "{raw:?}");
        }
        assert_eq!(
            clean(&"é".repeat(2000)).unwrap().chars().count(),
            MAX_NAME_CHARS
        );
        let zalgo = format!("x{}b", "\u{301}".repeat(30));
        assert_eq!(clean(&zalgo).unwrap(), "x\u{301}\u{301}b");
    }

    /// Whatever goes in: only what may be shown comes out, and it stays as it is.
    #[test]
    fn cleaning_twice_changes_nothing() {
        let mut seed = 7u64;
        let mut next = |n: u64| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) % n
        };
        for _ in 0..3_000 {
            let raw: String = (0..next(60))
                .filter_map(|_| {
                    let top = [0x80, 0x400, 0x3000, 0x11_0000][next(4) as usize];
                    char::from_u32(next(top) as u32)
                })
                .collect();
            let Some(once) = clean(&raw) else { continue };
            assert_eq!(clean(&once).as_ref(), Some(&once), "{raw:?}");
            assert!(once.chars().count() <= MAX_NAME_CHARS);
            assert!(once.chars().all(|c| part(c).is_some()), "{once:?}");
        }
    }

    #[test]
    fn a_session_number_after_an_agents_family_is_refused_and_a_person_is_not() {
        let like = |raw: &str| like_a_session(&clean(raw).unwrap(), |f| f == "robodev");
        for n in [
            "claude-9999",
            "Claude-beef",
            "\u{441}laude-3f9a",
            "c1aude-3f9a",
            "cIaude-3f9a",
            "CLAUDE-3F9A",
            "claude 3f9a",
            "claude_12O4",
            "claude3f9a",
            "claude-7b2c.",
            "claude-7b2c'",
            "claude-7b2c_",
            "claude-7b2c -",
            "claude-7b2c jr",
            "claude-7b2c\u{34f}",
            "\u{217d}\u{217c}aude-7b2c",
            "claude\u{2010}7b2c",
            "claude-9999<",
            "'claude'-7b2c",
            "cláude-7b2c",
            "robo-dev-77aa",
        ] {
            assert!(like(n), "{n:?}");
        }
        for n in [
            "Claude",
            "claude",
            "Claude Adele",
            "Claude-Adele",
            "Jean-Claude",
            "Claude-Marie",
            "Claude-Ada",
            "Claude Bell 22",
            "Claude 3",
            "claudette",
            "desktop-3f9a",
            "ann",
        ] {
            assert!(!like(n), "{n:?}");
        }
        assert_eq!(
            family("robo-dev-3f9a/Explore-1").as_deref(),
            Some("robodev")
        );
        assert_eq!(family("solo"), None);
        assert_eq!(family("--3f9a"), None);
    }

    #[test]
    fn look_alike_letters_are_read_as_the_latin_ones() {
        for (spelt, read) in [
            ("cl\u{430}ude", "claude"),
            ("\u{441}\u{435}\u{440}\u{443}\u{445}", "cepyx"),
            ("\u{3b1}\u{3bf}\u{3bd}", "aov"),
        ] {
            assert_eq!(as_read(spelt), as_read(read), "{spelt}");
        }
    }

    #[test]
    fn nobody_is_taken_for_somebody_who_is_here() {
        let people = Arc::new(People::default());
        let take = |raw: &str, page: &str| people.take(raw, page, |_| false);
        let ann = take("Ann B", "1").unwrap();
        for raw in [
            "ann b",
            "Ann-B",
            "\u{410}nn B",
            "Ann B.",
            "AnnB",
            "A\u{301}nn B",
        ] {
            assert_eq!(
                take(raw, "2").unwrap_err(),
                Refusal::Taken("Ann B".into()),
                "{raw:?}"
            );
        }
        // Cleaned to the same spelling, it is the same person's second window.
        let window = take(" Ann\u{34f} \u{ff22}", "2").unwrap();
        assert_eq!(window.as_str(), "Ann B");
        assert!(take("Anna B", "2").is_ok());
        assert!(take("ann b", "1").is_err(), "the other window is Ann B");
        drop(window);
        // One may spell one's own name anew, and then that is the name.
        let anew = take("ann b", "1").unwrap();
        drop(ann);
        assert_eq!(
            take("Ann B", "2").unwrap_err(),
            Refusal::Taken("ann b".into())
        );
        drop(anew);
        assert!(people.0.lock().is_empty());
    }

    #[test]
    fn a_name_the_server_gives_out_cannot_be_chosen_but_can_be_kept() {
        let people = Arc::new(People::default());
        let take =
            |raw: &str, page: &str| people.take(raw, page, |_| false).map(|n| n.name.clone());
        let given = people.give("guest-7".into(), "1").unwrap();
        for raw in [
            "guest-7",
            "guest-8",
            "Guest 7",
            "voice-1",
            "gu\u{435}st-7",
            "guest7.",
        ] {
            assert_eq!(take(raw, "2"), Err(Refusal::Given), "{raw:?}");
        }
        assert_eq!(take("guest-7", "1").unwrap(), "guest-7", "for its voice");
        assert_eq!(take("guest-8", "1"), Err(Refusal::Given));
        for raw in ["guest-of-honour", "guest", "voice-over", "Guest Star"] {
            assert_eq!(take(raw, "2").unwrap(), raw);
        }
        assert!(is_given(given.as_str()) && !is_given("guest-of-honour") && !is_given("guest-"));
        drop(given);
        assert_eq!(take("guest-7", "1"), Err(Refusal::Given));
    }

    #[test]
    fn an_agent_is_judged_by_what_is_left_of_the_name() {
        let people = Arc::new(People::default());
        let agent = |n: &str| n == "robot";
        let got = people.take("ro<\u{34f}>bot", "1", agent);
        assert_eq!(got.unwrap_err(), Refusal::Agent);
        let got = people.take("<>", "1", agent);
        assert_eq!(got.unwrap_err(), Refusal::Empty);
    }
}
