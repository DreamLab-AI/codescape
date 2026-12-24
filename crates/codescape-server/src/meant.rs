//! Whom a typed or spoken name means. Several may be called the same, so the answer
//! can be more than one, and whoever asked is then told who they are.

use unicode_normalization::UnicodeNormalization;

use codescape_collab::normalise_spoken;

use crate::names::as_read;

/// Somebody who may be meant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Known {
    /// Actor id.
    pub id: u32,
    /// The name, or an agent's label.
    pub label: String,
    /// The server's number for one of several people whose names read alike.
    pub number: Option<u32>,
    /// Whether it is an agent.
    pub agent: bool,
}

/// `name` as commands arrive: the grammar lowers it and writes number words as digits.
fn heard(name: &str) -> String {
    let spoken = normalise_spoken(name);
    let bare = spoken.strip_prefix("the ").unwrap_or(&spoken);
    bare.nfkc().filter(|c| c.is_alphanumeric()).collect()
}

/// Those of `known` that `asked` means, and only the best kind of match: the
/// server's number (`ann 2`), the exact name, a name that reads the same, then a
/// name that contains it. Of those, agents go before people, and a session before
/// its subagents. More than one left means that the name does not tell them apart.
pub fn meant<'a>(asked: &str, known: &'a [Known]) -> Vec<&'a Known> {
    let want = heard(asked);
    if want.is_empty() {
        return vec![];
    }
    let read = as_read(&want);
    let numbered = asked
        .trim()
        .rsplit_once(|c: char| c.is_whitespace() || c == '\u{b7}')
        .and_then(|(name, n)| Some((as_read(&heard(name)), n.parse::<u32>().ok()?)));
    let person_no = |k: &Known, first: bool| {
        numbered.as_ref().is_some_and(|(name, n)| {
            let own = k.number.or(first.then_some(1));
            !k.agent && own == Some(*n) && as_read(&k.label) == *name
        })
    };
    // A subagent is shown by the last part of its label.
    let called = |k: &Known| {
        let short = k.label.rsplit('/').next().filter(|_| k.agent);
        heard(&k.label) == want || short.is_some_and(|s| heard(s) == want)
    };
    let tests: [&dyn Fn(&Known) -> bool; 5] = [
        // The server's number before a name that somebody typed to look like one.
        &|k| person_no(k, false),
        &called,
        &|k| person_no(k, true),
        &|k| as_read(&k.label) == read,
        &|k| heard(&k.label).contains(&want),
    ];
    let mut fit: Vec<&Known> = tests
        .iter()
        .map(|test| known.iter().filter(|k| test(k)).collect::<Vec<_>>())
        .find(|fit| !fit.is_empty())
        .unwrap_or_default();
    if fit.iter().any(|k| k.agent) {
        fit.retain(|k| k.agent);
        let sessions: Vec<String> = fit.iter().map(|k| format!("{}/", k.label)).collect();
        fit.retain(|k| !sessions.iter().any(|s| k.label.starts_with(s)));
    }
    fit.sort_by_key(|k| (k.label.to_lowercase(), k.number));
    fit
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all() -> Vec<Known> {
        [
            (1, "claude-3f9a", None, true),
            (2, "claude-3f9a/Explore-1", None, true),
            (3, "robo-7b2c", None, true),
            (4, "codex:tab0", None, true),
            (10, "my claude", None, false),
            (11, "Ann", None, false),
            (12, "\u{410}nn", Some(2), false),
            (13, "Ann", Some(3), false),
            (14, "Ann 2", None, false),
            (15, "Room", None, false),
            (16, "Room 1", None, false),
            (17, "The Two Socks", None, false),
            (18, "Seán O’Brien", None, false),
            (19, "น้ำ", None, false),
        ]
        .map(|(id, label, number, agent)| Known {
            id,
            label: label.into(),
            number,
            agent,
        })
        .into()
    }

    #[test]
    fn a_name_means_the_exact_one_then_agents_then_people() {
        let known = all();
        for (asked, ids) in [
            // An agent, though somebody else's name contains it, and no subagent.
            ("claude", &[1][..]),
            ("claude 3f9a", &[1]),
            ("explore 1", &[2]),
            ("my claude", &[10]),
            ("codex tab 0", &[4]),
            // Two of one name, and each by number.
            ("ann", &[11, 13]),
            ("ann 1", &[11]),
            ("ann 2", &[12]),
            ("ann · 2", &[12]),
            ("ann 3", &[13]),
            // The name typed to look like a number is somebody too.
            ("ann 2 1", &[14]),
            ("room 1", &[16]),
            ("room", &[15]),
            ("2 socks", &[17]),
            ("the 2 socks", &[17]),
            ("seán o'brien", &[18]),
            ("sean o'brien", &[18]),
            ("น้ำ", &[19]),
            ("ann 9", &[]),
            ("bob", &[]),
            ("...", &[]),
        ] {
            let got: Vec<u32> = meant(asked, &known).iter().map(|k| k.id).collect();
            assert_eq!(got, ids, "{asked}");
        }
        let mut two = all();
        two.push(Known {
            id: 5,
            label: "claude-1111".into(),
            number: None,
            agent: true,
        });
        let got: Vec<u32> = meant("claude", &two).iter().map(|k| k.id).collect();
        assert_eq!(got, [5, 1]);
    }
}
