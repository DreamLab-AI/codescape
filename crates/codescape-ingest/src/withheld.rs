//! Keeping the names of withheld files out of the graph.
//!
//! A configuration file that is not listed can still be named by what refers to
//! it: an import, a `source`, a tsconfig `extends`, a comment. [`Names`] holds
//! the withheld files on disk, kept current from file events, and [`scrub`]
//! removes what would name one.

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::engine::{ast_tier, attr_str, engine_err, is_file_node, node_key, Graph, PathFilter};
use crate::{plain, IngestError};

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
    /// Files that came in and that the resident graph was not scrubbed of.
    new: Vec<String>,
    /// Changes since [`Names::begin`], which the walk may have missed.
    since: Option<Vec<(String, bool)>>,
}

impl State {
    fn insert(&mut self, rel: String) -> bool {
        let new = self.files.insert(rel.clone());
        if new {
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

/// Whether a node only stands for something named elsewhere: a package, an
/// unresolved import, a value quoted in a manifest.
fn is_reference(id: &Value, a: &graphicle::record::Attributes) -> bool {
    attr_str(a, "source_file").is_empty()
        || !matches!(attr_str(a, "file_type"), "" | "code" | "document")
        || node_key(id).starts_with("ref_")
        || !ast_tier(a)
}

/// Remove the nodes that name a withheld configuration file: the import of
/// `./acme.json`, the `source wg0.conf`, the `extends` of another tsconfig.
/// A reference is matched with or without the extension; a symbol only by a
/// whole file name, so a `Config` beside `config.toml` stays.
/// Returns whether anything went.
pub(crate) fn scrub(graph: &mut Graph, filter: &PathFilter) -> Result<bool, IngestError> {
    let state = filter.withheld_names().0.lock();
    let files = &state.files;
    if files.is_empty() {
        return Ok(false);
    }
    let mut names = HashSet::new();
    // Forms specific enough to match the end of a longer id.
    let mut tails = HashSet::new();
    let mut stems = HashSet::new();
    for rel in files {
        let name = rel.rsplit('/').next().unwrap_or(rel);
        let stem = |s: &str| {
            s.rsplit_once('.')
                .map_or_else(|| s.to_string(), |x| x.0.into())
        };
        names.insert(name.to_lowercase());
        tails.insert(slug(name));
        tails.insert(slug(rel));
        if rel.contains('/') {
            tails.insert(slug(&stem(rel)));
        }
        stems.insert(slug(&stem(name)));
    }
    let named = |text: &str| {
        let s = slug(text);
        let s = s.strip_prefix("ref_").unwrap_or(&s);
        stems.contains(s)
            || tails.contains(s)
            || s.match_indices('_')
                .any(|(i, _)| tails.contains(&s[i + 1..]))
    };
    let gone: Vec<Value> = graph
        .nodes()
        .iter()
        .filter(|n| {
            let a = &n.attributes;
            // A listed file is itself, whatever another file is called.
            let source = attr_str(a, "source_file");
            if is_file_node(a) && !source.is_empty() && !files.contains(source) {
                return false;
            }
            let label = attr_str(a, "label");
            let base = label.rsplit('/').next().unwrap_or(label).to_lowercase();
            names.contains(&base)
                || (is_reference(&n.id, a) && (named(label) || named(&node_key(&n.id))))
        })
        .map(|n| n.id.clone())
        .collect();
    graph.remove_nodes_from(&gone).map_err(engine_err)?;
    Ok(!gone.is_empty())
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
