//! Keeping the names of withheld files out of the graph.
//!
//! A configuration file that is not listed can still be named by what refers to
//! it: an import, a `source`, a tsconfig `extends`, a comment. [`Names`] holds
//! the withheld files on disk, kept current from file events, and [`scrub`]
//! removes what would name one.
//!
//! graphicle's id for `./redis.json` and for the package `redis` can be the same
//! word, so a reference is judged by how its source line spells it, not by the
//! word: a package stays, whatever a withheld file is called.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::engine::{attr_str, engine_err, is_file_node, node_key, Graph, PathFilter};
use crate::packages::{family, inside, Packages};
use crate::{plain, IngestError};

/// Lines of one statement searched for the file or package it imports from.
const STATEMENT_LINES: usize = 200;

/// One spelling per name: composed and in lower case.
fn fold(s: &str) -> String {
    s.nfc().collect::<String>().to_lowercase()
}

/// Letters and digits, folded, `_` between runs of them: how a path, an import
/// specifier and graphicle's id for either compare.
pub(crate) fn slug(s: &str) -> String {
    fold(s)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("_")
}

fn last(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// `path` without the extension of its last component.
fn stem(path: &str) -> &str {
    match path.rsplit_once('.') {
        Some((s, ext)) if !ext.contains('/') => s,
        _ => path,
    }
}

/// The withheld files on disk, as paths relative to the root.
#[derive(Debug, Default)]
pub(crate) struct Names(Mutex<State>);

#[derive(Debug, Default)]
struct State {
    files: BTreeSet<String>,
    /// How many of `files` have each (folded) name.
    names: HashMap<String, usize>,
    /// Files that came in and that the resident graph was not scrubbed of.
    new: Vec<String>,
    /// Changes since [`Names::begin`], which the walk may have missed.
    since: Option<Vec<(String, bool)>>,
}

impl State {
    fn insert(&mut self, rel: String) -> bool {
        let name = fold(last(&rel));
        let new = self.files.insert(rel.clone());
        if new {
            *self.names.entry(name).or_default() += 1;
            self.new.push(rel);
        }
        new
    }

    /// Forget `rel` and everything below it.
    fn remove(&mut self, rel: &str) {
        let below = format!("{rel}/");
        let gone: Vec<String> = self
            .files
            .range(below.clone()..)
            .take_while(|f| f.starts_with(&below))
            .cloned()
            .chain(self.files.get(rel).cloned())
            .collect();
        for f in gone {
            self.files.remove(&f);
            let name = fold(last(&f));
            if let Some(n) = self.names.get_mut(&name) {
                *n -= 1;
                if *n == 0 {
                    self.names.remove(&name);
                }
            }
        }
    }
}

impl Names {
    /// Add one file; whether it was not known.
    pub(crate) fn insert(&self, rel: String) -> bool {
        let mut s = self.0.lock();
        if let Some(log) = &mut s.since {
            log.push((rel.clone(), true));
        }
        s.insert(rel)
    }

    /// Forget a file, or a directory with all below it.
    pub(crate) fn remove(&self, rel: &str) {
        let mut s = self.0.lock();
        if let Some(log) = &mut s.since {
            log.push((rel.to_string(), false));
        }
        s.remove(rel);
    }

    /// A walk of the whole tree starts: remember what changes meanwhile.
    pub(crate) fn begin(&self) {
        self.0.lock().since = Some(Vec::new());
    }

    /// The walk of `dir` (`""` for the whole tree) found exactly `found`.
    pub(crate) fn replace(&self, dir: &str, found: Vec<String>) {
        let mut s = self.0.lock();
        let found: BTreeSet<String> = found.into_iter().collect();
        let below = format!("{dir}/");
        let gone: Vec<String> = s
            .files
            .iter()
            .filter(|f| (dir.is_empty() || f.starts_with(&below)) && !found.contains(*f))
            .cloned()
            .collect();
        for f in gone {
            s.remove(&f);
        }
        for f in found {
            s.insert(f);
        }
        if dir.is_empty() {
            for (rel, added) in s.since.take().unwrap_or_default() {
                if added {
                    s.insert(rel);
                } else {
                    s.remove(&rel);
                }
            }
        }
    }

    /// The files that came in since the last call.
    pub(crate) fn take_new(&self) -> Vec<String> {
        std::mem::take(&mut self.0.lock().new)
    }
}

/// How a statement names what it imports from.
enum Spec {
    /// A path, or a word that is looked up as one.
    Path(String),
    /// A package by its name, perhaps with a path inside it.
    Package(String),
}

impl Spec {
    /// Whether graphicle's id `key` (a slug) can come from this one.
    fn is_about(&self, key: &str) -> bool {
        let (Spec::Path(s) | Spec::Package(s)) = self;
        let s = slug(stem(last(s).trim_matches('.')));
        !s.is_empty() && format!("_{key}_").contains(&format!("_{s}_"))
    }
}

/// The quoted strings of a line, each with the text before it.
fn quoted(line: &str) -> Vec<(&str, &str)> {
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(i) = line[at..].find(['"', '\'', '`']) {
        let open = at + i;
        let quote = line[open..].chars().next().unwrap_or('"');
        let Some(len) = line[open + 1..].find(quote) else {
            break;
        };
        out.push((&line[..open], &line[open + 1..open + 1 + len]));
        at = open + 1 + len + 1;
    }
    out
}

/// What a line of JavaScript or TypeScript imports from.
fn js_specs(line: &str) -> Vec<Spec> {
    quoted(line)
        .into_iter()
        .filter(|(before, _)| {
            let b = before.trim_end();
            let call = b.strip_suffix('(').map(str::trim_end);
            let call = call.is_some_and(|b| {
                ["require", "import", "resolve"]
                    .iter()
                    .any(|w| b.ends_with(w))
            });
            call || b.ends_with("from") || b.ends_with("import")
        })
        .map(|(_, s)| {
            // `raw-loader!./a.json?raw`: the file is in the middle.
            let s = s.rsplit('!').next().unwrap_or(s);
            let s = s.split('?').next().unwrap_or(s);
            if s.starts_with(['.', '/', '~', '#', '$']) || s.starts_with("@/") {
                Spec::Path(s.to_string())
            } else {
                Spec::Package(s.to_string())
            }
        })
        .collect()
}

/// What the statement starting at `lines[0]` of a file in `lang` imports from.
/// Empty when it names it without quotes and not as a path, as `use redis::Client`
/// does.
fn specs(lang: Option<&str>, rel: &str, lines: &[&str]) -> Vec<Spec> {
    let Some(&line) = lines.first() else {
        return Vec::new();
    };
    let package = |s: &str| Spec::Package(s.to_string());
    let path = |s: &str| Spec::Path(s.to_string());
    match lang {
        Some("js") => lines
            .iter()
            .take(STATEMENT_LINES)
            .map(|line| js_specs(line))
            .find(|found| !found.is_empty())
            .unwrap_or_default(),
        Some("shell") => line
            .split_whitespace()
            .map(|w| path(w.trim_matches(['"', '\'', ';', '(', ')', '`'])))
            .collect(),
        Some("python") => {
            let from = line.trim_start().strip_prefix("from ");
            let module = from.and_then(|m| m.split_whitespace().next());
            let Some(m) = module.filter(|m| m.starts_with('.')) else {
                return Vec::new();
            };
            let name = m.trim_start_matches('.');
            let up = "../".repeat(m.len() - name.len() - 1);
            vec![path(&format!("./{up}{}", name.replace('.', "/")))]
        }
        _ => {
            let angled = line.split_once('<').and_then(|(_, r)| r.split_once('>'));
            if let Some((name, _)) = angled.filter(|_| lang == Some("c")) {
                return vec![package(name)];
            }
            // `require 'redis'` is a package where a path has its own word.
            let by_path = lang == Some("c")
                || rel.ends_with(".php")
                || ["require_relative", "load", "include", "source"]
                    .iter()
                    .any(|w| line.contains(w));
            quoted(line)
                .into_iter()
                .map(|(_, s)| {
                    if by_path || s.starts_with(['.', '/', '~', '$']) {
                        path(s)
                    } else {
                        package(s)
                    }
                })
                .collect()
        }
    }
}

/// Judges references against the withheld names, reading each source once.
struct Judge<'a> {
    filter: &'a PathFilter,
    packages: &'a Packages,
    state: &'a State,
    /// Paths of the withheld files without extension, as slugs, whole and from
    /// every directory on; the last component alone is in `stems`.
    tails: Option<HashSet<String>>,
    stems: HashSet<String>,
    /// Withheld names with a space or the like in them, which no word can match.
    odd: Vec<&'a str>,
    /// Text of the sources read, and where each line starts.
    sources: HashMap<String, (String, Vec<usize>)>,
}

/// What a file name in a text may consist of when it is looked for word by word.
fn in_word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '.' | '_' | '-')
}

impl Judge<'_> {
    fn index(&mut self) -> &HashSet<String> {
        if self.tails.is_none() {
            let mut tails = HashSet::new();
            for rel in &self.state.files {
                let bare = stem(rel);
                self.stems.insert(slug(last(bare)));
                tails.insert(slug(last(rel)));
                let mut from = bare;
                while let Some((_, rest)) = from.split_once('/') {
                    tails.insert(slug(from));
                    from = rest;
                }
            }
            self.tails = Some(tails);
        }
        self.tails.get_or_insert_with(HashSet::new)
    }

    /// Whether some withheld file is called `path` but for its extension.
    fn known(&mut self, path: &str) -> bool {
        let s = slug(path);
        !s.is_empty() && (self.index().contains(&s) || self.stems.contains(&s))
    }

    /// Whether `path`, written in the file `from`, leads to a withheld file. One
    /// that is not on this disk, or in an ignored folder, is known by its kind.
    fn path_is_withheld(&mut self, from: &str, path: &str) -> bool {
        let path = path.trim_end_matches(['.', ' ']).replace('\\', "/");
        let name = last(&path);
        if name.is_empty() {
            return false;
        }
        let dir = from.rsplit_once('/').map_or("", |(d, _)| d);
        let near = (!path.starts_with(['/', '~', '#', '$', '@']))
            .then(|| inside(dir, &path))
            .flatten();
        let rel = near.as_deref().unwrap_or(name);
        if name.starts_with('.') || self.filter.withholds(Path::new(rel)) {
            return true;
        }
        if near.as_deref().is_some_and(|rel| self.beside(rel)) {
            return true;
        }
        // From a root that is not known here: an alias, a variable, or the
        // directory a script is run in.
        let shell = family(from) == Some("shell");
        if near.is_none() || (shell && !path.starts_with('.')) {
            let rest = path.trim_start_matches(['/', '~', '#', '@']);
            let rest = match rest.strip_prefix('$') {
                Some(r) => r.split_once('/').map_or("", |(_, r)| r),
                None => rest,
            };
            return self.known(rest);
        }
        false
    }

    /// Whether a withheld file is called `rel` and an extension.
    fn beside(&self, rel: &str) -> bool {
        let (dir, name) = rel.rsplit_once('/').unwrap_or(("", rel));
        let want = fold(name);
        let Ok(entries) = std::fs::read_dir(self.filter.root().join(dir)) else {
            return false;
        };
        entries.flatten().any(|e| {
            let file = e.file_name();
            let file = file.to_string_lossy();
            fold(stem(&file)) == want
                && file.contains('.')
                && self.filter.withholds(&Path::new(dir).join(&*file))
        })
    }

    fn is_withheld(&mut self, from: &str, spec: &Spec) -> bool {
        let name = match spec {
            Spec::Path(p) => return self.path_is_withheld(from, p),
            Spec::Package(name) => name,
        };
        let parts = if name.starts_with('@') { 2 } else { 1 };
        let package: Vec<&str> = name.splitn(parts + 1, '/').take(parts).collect();
        if self.packages.declared.contains(&slug(&package.join("/"))) {
            return false;
        }
        // Not declared: `conf/app` and `conf/app.json` may be a path from a base
        // directory. No other language imports files in this form.
        self.filter.withholds(Path::new(last(name)))
            || (family(from) == Some("js") && name.contains('/') && self.known(name))
    }

    /// Whether the link from `from` at `location` to the node `key` names a
    /// withheld file.
    fn link_is_withheld(&mut self, from: &str, location: &str, key: &str) -> bool {
        let line = crate::map::parse_location(location).map_or(0, |(l, _)| l as usize);
        let root = self.filter.root();
        let source = self.sources.entry(from.to_string()).or_insert_with(|| {
            let text = std::fs::read(root.join(from))
                .map(|b| String::from_utf8_lossy(&b).into_owned())
                .unwrap_or_default();
            let starts = std::iter::once(0)
                .chain(text.match_indices('\n').map(|(i, _)| i + 1))
                .collect();
            (text, starts)
        });
        let start = source.1.get(line.saturating_sub(1)).copied();
        let rest = start.map_or("", |at| &source.0[at..]);
        let lines: Vec<&str> = rest.lines().take(STATEMENT_LINES).collect();
        let key = slug(key);
        let js = family(from) == Some("js");
        let mut found = specs(family(from), from, &lines);
        if found.iter().any(|s| s.is_about(&key)) {
            // Several on one line: the one this link is about.
            found.retain(|s| s.is_about(&key));
        } else if js {
            // `export { x }` can stand far from the import it passes on.
            found = self.specs_about(from, &key);
        } else if found.is_empty() && line > 0 && !lines.is_empty() {
            // Said without quotes, so by a name of the language and not a path.
            return false;
        }
        if found.is_empty() {
            self.key_is_withheld(&key)
        } else {
            found.iter().any(|s| self.is_withheld(from, s))
        }
    }

    /// What `from`, a source already read, imports anywhere that `key` is about.
    fn specs_about(&self, from: &str, key: &str) -> Vec<Spec> {
        let text = self.sources.get(from).map_or("", |s| s.0.as_str());
        text.lines()
            .flat_map(js_specs)
            .filter(|s| s.is_about(key))
            .collect()
    }

    /// Whether an id, all that is known, is that of a withheld file.
    fn key_is_withheld(&mut self, key: &str) -> bool {
        let key = key.strip_prefix("ref_").unwrap_or(key);
        if self.packages.declared.contains(key) {
            return false;
        }
        let tails = self.index();
        tails.contains(key)
            || key
                .match_indices('_')
                .any(|(i, _)| tails.contains(&key[i + 1..]))
            || self.stems.contains(key)
    }

    /// Whether a text contains the whole name of a withheld file.
    fn mentions(&self, text: &str) -> bool {
        if self.state.names.is_empty() {
            return false;
        }
        let text = fold(text);
        let mut words = text.split(|c| !in_word(c));
        words.any(|w| self.state.names.contains_key(w.trim_end_matches('.')))
            || self.odd.iter().any(|n| text.contains(n))
    }
}

/// Whether anything in `graph` might be named after one of `files`: cheaper than
/// [`scrub`], which reads the sources, and true too often rather than too rarely.
pub(crate) fn concerns(graph: &Graph, files: &[String]) -> bool {
    // Many at once are a checkout, and the answer would be yes.
    const MANY: usize = 50;
    let names: Vec<(String, String)> = files
        .iter()
        .map(|f| (slug(stem(last(f))), fold(last(f))))
        .collect();
    files.len() > MANY
        || graph.nodes().iter().any(|n| {
            let key = node_key(&n.id);
            let label = attr_str(&n.attributes, "label");
            let label = (label.contains('.') || !label.is_ascii()).then(|| fold(label));
            names.iter().any(|(stem, name)| {
                key.contains(stem.as_str()) || label.as_ref().is_some_and(|l| l.contains(name))
            })
        })
}

/// Remove what names a withheld file from `graph`: links whose source line refers
/// to one, the nodes nothing else refers to, and comments, headings and manifest
/// keys that spell a name out. With `touched`, only what those files say is
/// judged; the rest was judged before. Returns whether anything went.
pub(crate) fn scrub(
    graph: &mut Graph,
    filter: &PathFilter,
    packages: &Packages,
    touched: Option<&BTreeSet<String>>,
) -> Result<bool, IngestError> {
    let state = filter.withheld_names().0.lock();
    let mut judge = Judge {
        filter,
        packages,
        state: &state,
        tails: None,
        stems: HashSet::new(),
        odd: state
            .names
            .keys()
            .map(String::as_str)
            .filter(|n| n.contains(|c| !in_word(c)))
            .collect(),
        sources: HashMap::new(),
    };
    let within = |file: &str| touched.is_none_or(|t| t.contains(file));
    let mut gone: BTreeSet<usize> = BTreeSet::new();
    for (i, n) in graph.nodes().iter().enumerate() {
        let a = &n.attributes;
        let (source, label) = (attr_str(a, "source_file"), attr_str(a, "label"));
        // A listed file is itself, whatever another file is called.
        if !within(source) || (is_file_node(a) && !source.is_empty()) {
            continue;
        }
        let manifest = source.ends_with(".json");
        let spelled = manifest
            && match attr_str(a, "file_type") {
                // `extends` and dependencies: the label is what the file says.
                "concept" if label.starts_with(['.', '/']) => judge.path_is_withheld(source, label),
                "concept" => judge.is_withheld(source, &Spec::Package(label.into())),
                _ => label.starts_with("./") && judge.path_is_withheld(source, label),
            };
        if spelled || judge.mentions(label) {
            gone.insert(i);
        }
    }
    // The ids of the keys below a manifest key begin with its own.
    let mut keys: Vec<usize> = gone.iter().copied().collect();
    while let Some(i) = keys.pop() {
        let file = |i: usize| attr_str(&graph.nodes()[i].attributes, "source_file");
        if file(i).ends_with(".json") {
            for (_, v, e) in graph.out_edges(i) {
                let below = attr_str(&e.attributes, "relation") == "contains";
                if below && file(v) == file(i) && gone.insert(v) {
                    keys.push(v);
                }
            }
        }
    }
    let imports = |e: &graphicle::record::Attributes| {
        attr_str(e, "relation").starts_with("import") || attr_str(e, "relation") == "re_exports"
    };
    // A package or a file not in the graph; one a manifest also lists has that
    // manifest as its source.
    let stands_for_another = |a: &graphicle::record::Attributes| {
        attr_str(a, "source_file").is_empty() || attr_str(a, "file_type") == "concept"
    };
    let mut links: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();
    for (u, v, e) in graph.iter_edges() {
        let (e, to) = (&e.attributes, &graph.nodes()[v]);
        let from = attr_str(e, "source_file");
        if imports(e)
            && within(from)
            && !from.ends_with(".json")
            && stands_for_another(&to.attributes)
            && judge.link_is_withheld(from, attr_str(e, "source_location"), &node_key(&to.id))
        {
            links.entry(v).or_default().insert(u);
        }
    }
    for (&v, from) in &links {
        let other = graph
            .in_edges(v)
            .iter()
            .any(|(u, _, e)| imports(&e.attributes) && !from.contains(u));
        if !other {
            gone.insert(v);
        }
    }
    drop(state);
    if gone.is_empty() && links.is_empty() {
        return Ok(false);
    }
    let id = |i: usize| graph.nodes()[i].id.clone();
    let links: Vec<(Value, Value, Option<Value>)> = links
        .iter()
        .flat_map(|(&v, from)| from.iter().map(move |&u| (id(u), id(v), None)))
        .collect();
    let gone: Vec<Value> = gone.into_iter().map(id).collect();
    graph.remove_edges_from(&links);
    graph.remove_nodes_from(&gone).map_err(engine_err)?;
    Ok(true)
}

impl PathFilter {
    /// Keep the withheld names current with a path that was created, changed or
    /// removed. Whether that brought a name the graph may still contain.
    /// Directories are read by [`PathFilter::collect_under`].
    pub(crate) fn note(&self, path: &PathBuf) -> bool {
        let Some(rel) = crate::engine::rel_of(self.root(), path) else {
            return false;
        };
        // The link itself, not where it leads: its name is what is withheld.
        match std::fs::symlink_metadata(path) {
            Ok(m) => !m.is_dir() && self.withheld(path) && self.withheld_names().insert(rel),
            Err(_) => {
                self.withheld_names().remove(&rel);
                false
            }
        }
    }

    /// Whether a file of this path would be withheld: every configuration file
    /// unless they were asked for, and one that looks like it holds keys either
    /// way ([`plain::private_name`]).
    pub(crate) fn withholds(&self, rel: &Path) -> bool {
        plain::is_config(rel) && (!self.show_config() || plain::has_private_name(rel))
    }
}
