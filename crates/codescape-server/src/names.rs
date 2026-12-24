//! What a person may be called. There is no sign-in, so a name is text from a
//! stranger that everybody else sees: it is kept short and visible, and nothing
//! follows from it. Who is an agent is told by the kind the server gives an actor,
//! and people who read alike are told apart by the server's own number ([`crate::people`]).

use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory, UnicodeGeneralCategory};
use unicode_script::{Script, UnicodeScript};
use unicode_security::confusable_detection::skeleton;
use unicode_security::general_security_profile::IdentifierType;
use unicode_security::GeneralSecurityProfile;

/// Longest name, in characters. The client cuts to the same length.
pub const MAX_NAME_CHARS: usize = 40;
/// Characters read of what was sent; the rest cannot matter.
const MAX_RAW_CHARS: usize = 512;
/// Most marks stacked on one letter, none of them twice (Unicode TS 39, 5.4).
const MAX_STACKED: usize = 4;
/// Punctuation found in names: hyphens, stops, apostrophes, geresh and gershayim,
/// and the middle dots of Catalan and Japanese.
const PUNCTUATION: &str = "-_.'\u{2019}\u{2010}\u{5f3}\u{5f4}\u{b7}\u{30fb}\u{ff65}";
/// Whoever brings no usable name.
pub const NAMELESS: &str = "guest";
/// What the hook calls Claude Code's agents unless told otherwise.
const DEFAULT_AGENT: &str = "claude-";

/// What a character may be in a name.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    /// A letter or a number.
    Letter,
    /// A mark drawn above, below or through its letter.
    Stacked,
    /// A mark with a width of its own.
    Beside,
    Space,
    Other,
}

fn part(c: char) -> Option<Part> {
    if c.is_whitespace() {
        return Some(Part::Space);
    }
    if PUNCTUATION.contains(c) {
        return Some(Part::Other);
    }
    // Drawn as nothing, whatever its category; the Khitan filler is one, though the
    // tables do not say so.
    if c == '\u{16fe4}'
        || matches!(
            c.identifier_type(),
            Some(IdentifierType::Default_Ignorable | IdentifierType::Not_Character)
        )
    {
        return None;
    }
    use GeneralCategory as G;
    match c.general_category() {
        G::UppercaseLetter
        | G::LowercaseLetter
        | G::TitlecaseLetter
        | G::ModifierLetter
        | G::OtherLetter
        | G::DecimalNumber
        | G::LetterNumber
        | G::OtherNumber => Some(Part::Letter),
        G::NonspacingMark => Some(Part::Stacked),
        G::SpacingMark => Some(Part::Beside),
        _ => None,
    }
}

/// Whether words of `script` are spelt with joiners, which no other script needs.
fn spelt_with_joiners(script: Script) -> bool {
    use Script as S;
    matches!(
        script,
        S::Arabic
            | S::Syriac
            | S::Mongolian
            | S::Devanagari
            | S::Bengali
            | S::Gurmukhi
            | S::Gujarati
            | S::Oriya
            | S::Tamil
            | S::Telugu
            | S::Kannada
            | S::Malayalam
            | S::Sinhala
            | S::Khmer
            | S::Myanmar
    )
}

/// `raw` as it may be shown: as it was typed (in NFC), without what cannot be seen
/// or is no part of a name, at most [`MAX_NAME_CHARS`] long. `None` when no letter
/// or number is left.
pub fn clean(raw: &str) -> Option<String> {
    let mut out = String::new();
    let mut count = 0;
    // What the last character kept was; a mark needs a letter to sit on.
    let mut last = Part::Space;
    let mut script = Script::Unknown;
    let mut stacked: Vec<char> = Vec::new();
    let mut joiner = None;
    for c in raw.chars().take(MAX_RAW_CHARS).nfc() {
        if matches!(c, '\u{200c}' | '\u{200d}') {
            let inside = !matches!(last, Part::Space | Part::Other);
            joiner = (inside && spelt_with_joiners(script)).then_some(c);
            continue;
        }
        let Some(p) = part(c) else { continue };
        // Kept only once a letter follows that it can join.
        let joiner = joiner
            .take()
            .filter(|_| p == Part::Letter && spelt_with_joiners(c.script()));
        let bare = matches!(last, Part::Space | Part::Other);
        match p {
            Part::Space if last == Part::Space => continue,
            Part::Beside if bare => continue,
            Part::Stacked if bare || stacked.len() == MAX_STACKED || stacked.contains(&c) => {
                continue
            }
            Part::Stacked => stacked.push(c),
            Part::Letter => {
                stacked.clear();
                script = c.script();
            }
            _ => {}
        }
        if count + usize::from(joiner.is_some()) >= MAX_NAME_CHARS {
            break;
        }
        out.extend(joiner);
        out.push(if p == Part::Space { ' ' } else { c });
        count += 1 + usize::from(joiner.is_some());
        last = p;
    }
    // What was left out may have stood between a letter and its mark.
    let name = out.trim().nfc().collect::<String>();
    name.chars()
        .any(|c| part(c) == Some(Part::Letter))
        .then_some(name)
}

/// `name` as it is read rather than spelt: the confusable skeleton of Unicode TS 39,
/// on which case, spacing, punctuation and marks make no difference. It is right
/// often enough to number people by, and nothing more may depend on it.
pub fn as_read(name: &str) -> String {
    let lower = |s: String| s.chars().flat_map(char::to_lowercase).collect::<String>();
    // Once for the capitals as they look, and once for what they are in small.
    let once = lower(skeleton(&name.nfkc().collect::<String>()).collect());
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

/// Whether `name` is plainly a session of Claude Code: `claude-3f9a`.
pub fn is_plain_session(name: &str) -> bool {
    let name = name.to_lowercase();
    name.strip_prefix(DEFAULT_AGENT)
        .is_some_and(|n| n.len() >= 4 && n.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Why a name was not taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Refusal {
    /// Nothing of it can be shown.
    #[error("a name needs a letter or a digit")]
    Empty,
    /// It is an agent's.
    #[error("that name or kind belongs to an agent; agents join only through the activity feed")]
    Agent,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn honest_names_stay_as_they_were_typed() {
        for name in [
            "น้ำ",
            "צ׳רלי",
            "צה״ל",
            "علی\u{200c}رضا",
            "ジョン・スミス",
            "Seán O’Brien",
            "José",
            "Gal·la",
            "O'Brien-Smith_2.0",
            "李雷",
            "हिन्दी",
            "ශ්\u{200d}රී",
            "မြို့",
            "Nguyễn Thị Ánh",
            "ᏣᎳᎩ",
            "Louis Ⅻ",
        ] {
            assert_eq!(clean(name).as_deref(), Some(name));
        }
        assert_eq!(clean("Jose\u{301}").as_deref(), Some("José"));
    }

    #[test]
    fn what_cannot_be_seen_or_is_no_name_is_left_out() {
        for (raw, want) in [
            ("  Ann   B ", Some("Ann B")),
            ("<b onclick=x>Eve</b>", Some("b onclickxEveb")),
            ("a\nb\u{0}\u{7}c", Some("a bc")),
            ("\u{202e}nimda\u{2028}", Some("nimda")),
            ("a\u{200b}\u{2066}\u{feff}b\u{ad}", Some("ab")),
            ("a\u{34f}b\u{17b4}\u{fe0f}\u{180b}\u{16fe4}", Some("ab")),
            ("\u{3164}\u{ffa0}\u{115f}\u{1160}", None),
            // Joiners only between letters that are joined.
            ("a\u{200d}n\u{200c}n", Some("ann")),
            ("\u{200c}علی\u{200c}", Some("علی")),
            ("علی\u{200c} x", Some("علی x")),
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
        let marks: String = ('\u{300}'..'\u{320}').collect();
        let zalgo = clean(&format!("x{marks}b")).unwrap();
        assert!(zalgo.chars().count() <= 2 + MAX_STACKED, "{zalgo:?}");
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
        for _ in 0..20_000 {
            let raw: String = (0..next(60))
                .filter_map(|_| {
                    let (from, many) = [
                        (0, 0x80),
                        (0x300, 0x70),
                        (0x600, 0x100),
                        (0x900, 0x500),
                        (0x200c, 2),
                        (0, 0x11_0000),
                    ][next(6) as usize];
                    char::from_u32((from + next(many)) as u32)
                })
                .collect();
            let Some(once) = clean(&raw) else { continue };
            assert_eq!(clean(&once).as_ref(), Some(&once), "{raw:?}");
            assert!(once.chars().count() <= MAX_NAME_CHARS);
        }
    }

    #[test]
    fn look_alike_letters_are_read_as_the_latin_ones() {
        for (spelt, read) in [
            ("cl\u{430}ude", "claude"),
            ("\u{441}\u{435}\u{440}\u{443}\u{445}", "cepyx"),
            ("\u{3b1}\u{3bf}\u{3bd}", "aov"),
            ("\u{ff21}nn B.", "ann-b"),
        ] {
            assert_eq!(as_read(spelt), as_read(read), "{spelt}");
        }
        assert_ne!(as_read("Ann"), as_read("Anna"));
    }

    #[test]
    fn a_plain_session_is_known_and_nothing_else_is_guessed() {
        assert!(is_plain_session("claude-3f9a") && is_plain_session("Claude-BEEF01"));
        for n in [
            "claude",
            "Claude Adele",
            "claude-3f",
            "claude-marie",
            "my claude-3f9a",
        ] {
            assert!(!is_plain_session(n), "{n}");
        }
    }
}
