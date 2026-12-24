//! What a person may be called. There is no sign-in, so a name is text from a
//! stranger that everybody else sees: it is made short, plain and visible, and
//! it may not read as an agent's.

/// Longest name, in characters. The client cuts to the same length.
pub const MAX_NAME_CHARS: usize = 40;
/// Most combining marks in a row: enough for any language, too few to draw over
/// the lines above and below.
const MAX_MARKS: usize = 2;
/// What the hook calls Claude Code's agents unless told otherwise. Theirs before
/// the first has been heard of.
const DEFAULT_AGENT: &str = "claude";

/// Letters that are drawn as nothing, or are another alphabet's shape of A to Z
/// kept for mathematics and old character sets.
fn deceptive_letter(c: char) -> bool {
    matches!(c,
        '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}' | '\u{3164}' | '\u{ffa0}'
        | '\u{2100}'..='\u{214f}' | '\u{2460}'..='\u{24ff}'
        | '\u{ff00}'..='\u{ff65}'
        | '\u{1d400}'..='\u{1d7ff}' | '\u{1f100}'..='\u{1f2ff}')
}

/// A mark drawn on the letter before it.
fn is_mark(c: char) -> bool {
    matches!(c, '\u{300}'..='\u{36f}' | '\u{591}'..='\u{5bd}' | '\u{64b}'..='\u{65f}' | '\u{1ab0}'..='\u{1aff}' | '\u{1dc0}'..='\u{1dff}')
        // The scripts of South and South-East Asia write vowels as marks.
        || (matches!(c, '\u{900}'..='\u{109f}' | '\u{1780}'..='\u{17d3}') && !c.is_alphanumeric() && !matches!(c, '\u{964}' | '\u{965}'))
}

/// `raw` as it may be shown: letters, digits, single spaces and `-_.'`, at most
/// [`MAX_NAME_CHARS`] of them. Markup, line breaks, and invisible and
/// direction-changing characters are left out. `None` when no letter or digit
/// is left.
pub fn clean(raw: &str) -> Option<String> {
    let mut out = String::new();
    let (mut count, mut marks) = (0, 0);
    for c in raw.chars() {
        let c = if c.is_whitespace() { ' ' } else { c };
        if is_mark(c) {
            marks += 1;
            if marks > MAX_MARKS || out.is_empty() || out.ends_with(' ') {
                continue;
            }
        } else {
            let letter = c.is_alphanumeric() && !deceptive_letter(c);
            let gap = c == ' ' && !out.is_empty() && !out.ends_with(' ');
            if !letter && !gap && !"-_.'\u{2019}".contains(c) {
                continue;
            }
            marks = 0;
        }
        if count == MAX_NAME_CHARS {
            break;
        }
        out.push(c);
        count += 1;
    }
    let name = out.trim();
    name.chars()
        .any(char::is_alphanumeric)
        .then(|| name.to_owned())
}

/// The Latin letter `c` is taken for at a glance.
fn look(c: char) -> char {
    match c {
        '0' | 'о' | 'ο' | 'օ' => 'o',
        '1' | 'i' | 'ı' | 'і' | 'ι' | 'ӏ' | '|' => 'l',
        'а' | 'α' | 'ɑ' => 'a',
        'е' | 'ε' | 'ҽ' => 'e',
        'с' | 'ϲ' => 'c',
        'р' | 'ρ' => 'p',
        'у' | 'γ' => 'y',
        'х' | 'χ' => 'x',
        'ѕ' => 's',
        'ј' => 'j',
        'ԁ' => 'd',
        'ԛ' => 'q',
        'ԝ' => 'w',
        'һ' => 'h',
        'к' | 'κ' => 'k',
        'ո' => 'n',
        'υ' | 'ս' => 'u',
        'ν' => 'v',
        'ɡ' => 'g',
        c => c,
    }
}

/// `name` as it is read rather than spelt: case, spacing, punctuation, marks and
/// look-alike letters make no difference.
pub fn as_read(name: &str) -> String {
    name.chars()
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric() && !deceptive_letter(*c))
        .map(look)
        .collect()
}

/// The part of an agent's label that its fellows share: `claude` of `claude-3f9a`.
pub fn family(label: &str) -> Option<String> {
    let session = label.split('/').next().unwrap_or(label);
    let (family, _) = session.rsplit_once('-')?;
    Some(as_read(family)).filter(|f| !f.is_empty())
}

/// Whether `name` is made like an agent's label, a family and a session number
/// (`claude-3f9a`), for a family that `known` accepts. "Claude" and "Claude
/// Adele" are people.
pub fn like_a_session(name: &str, known: impl Fn(&str) -> bool) -> bool {
    let Some((at, sep)) = name
        .char_indices()
        .rev()
        .find(|(_, c)| !c.is_alphanumeric())
    else {
        return false;
    };
    let tail = &name[at + sep.len_utf8()..];
    let numbered = sep == '-' || tail.chars().any(|c| c.is_ascii_digit());
    let hex = as_read(tail)
        .chars()
        .all(|c| c.is_ascii_hexdigit() || matches!(c, 'o' | 'l'));
    let stem = as_read(&name[..at]);
    numbered && hex && tail.chars().count() >= 4 && (stem == DEFAULT_AGENT || known(&stem))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_short_plain_and_visible() {
        for (raw, want) in [
            ("  Ann   B ", Some("Ann B")),
            ("O'Brien-Smith_2.0", Some("O'Brien-Smith_2.0")),
            ("Zoë", Some("Zoë")),
            ("李雷", Some("李雷")),
            ("हिन्दी", Some("हिन्दी")),
            ("<b onclick=x>Eve</b>", Some("b onclickxEveb")),
            ("a\nb\u{0}\u{7}c", Some("a bc")),
            ("\u{202e}nimda", Some("nimda")),
            ("a\u{200b}\u{2066}\u{feff}b\u{ad}", Some("ab")),
            ("\u{3164}\u{ffa0}", None),
            ("\u{1d41a}\u{ff42}\u{24d2}", None),
            ("--- ''", None),
            ("", None),
        ] {
            assert_eq!(clean(raw).as_deref(), want, "{raw:?}");
        }
        assert_eq!(
            clean(&"é".repeat(200)).unwrap().chars().count(),
            MAX_NAME_CHARS
        );
        let zalgo = format!("a{}b", "\u{301}".repeat(30));
        assert_eq!(clean(&zalgo).unwrap(), "a\u{301}\u{301}b");
        for raw in ["Ann B", "हिन्दी", "x\u{301}\u{301}\u{301}"] {
            let once = clean(raw).unwrap();
            assert_eq!(
                clean(&once).as_ref(),
                Some(&once),
                "cleaning twice changes nothing"
            );
        }
    }

    #[test]
    fn a_session_number_after_an_agents_family_is_refused_and_a_person_is_not() {
        let none = |_: &str| false;
        for n in [
            "claude-9999",
            "Claude-beef",
            "сlaude-3f9a",
            "c1aude-3f9a",
            "claude 3f9a",
            "claude_12O4",
        ] {
            assert!(like_a_session(n, none), "{n}");
        }
        for n in [
            "Claude",
            "claude",
            "Claude Adele",
            "Jean-Claude",
            "Claude-Marie",
            "Claude-Ada",
            "desktop-3f9a",
            "ann",
        ] {
            assert!(!like_a_session(n, none), "{n}");
        }
        assert_eq!(
            family("robo-dev-3f9a/Explore-1").as_deref(),
            Some("robodev")
        );
        assert!(like_a_session("robo-dev-77aa", |f| f == "robodev"));
        assert_eq!(family("solo"), None);
    }
}
