//! The overview of a scene: which top-level directories are repositories of
//! their own, what depends on what between them, and which files are not the
//! authors' own work.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::engine::rel_of;
use crate::origin::{origin_of, Attributes, Origin};
use crate::packages::{is_manifest, top, Packages};

/// One package that depends on another.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct PackageUse {
    /// The dependent package.
    pub by: String,
    /// The package it depends on.
    pub package: String,
}

/// Dependencies from one top-level directory to another, read from manifests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EstateLink {
    /// Top-level directory of the dependent packages.
    pub from: String,
    /// Top-level directory of the packages depended on.
    pub to: String,
    /// The dependencies behind the link.
    pub uses: Vec<PackageUse>,
}

/// What [`crate::Ingestor::estate`] returns.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Estate {
    /// Top-level directories that are repositories of their own; empty when the
    /// scene is one repository.
    pub repositories: Vec<String>,
    /// Dependencies between top-level directories.
    pub links: Vec<EstateLink>,
    /// File node id → why it is not the repository's own work. Its symbols
    /// follow it.
    pub origins: BTreeMap<u32, Origin>,
}

/// What is read from the tree beside the graph, kept current with it.
#[derive(Debug, Default)]
pub(crate) struct Tree {
    pub(crate) origins: HashMap<String, Origin>,
    pub(crate) packages: Packages,
}

impl Tree {
    /// Read the manifests and judge the origin of every file in `rels`.
    pub(crate) fn read(root: &Path, rels: &[String]) -> Self {
        let mut attributes = Attributes::default();
        let origins: HashMap<String, Origin> = rels
            .iter()
            .filter_map(|r| Some((r.clone(), origin_of(root, r, &mut attributes)?)))
            .collect();
        let manifests: Vec<String> = rels
            .iter()
            .filter(|r| is_manifest(r.rsplit('/').next().unwrap_or("")))
            .cloned()
            .collect();
        let foreign = |dir: &str| {
            ["Cargo.toml", "package.json"]
                .iter()
                .any(|m| origins.contains_key(&format!("{dir}/{m}")))
        };
        let packages = Packages::read(root, &manifests, members(root, rels), foreign);
        Self { origins, packages }
    }

    /// Judge the changed files (absolute paths under `root`) again.
    pub(crate) fn rejudge(&mut self, root: &Path, changed: &BTreeSet<PathBuf>) {
        let mut attributes = Attributes::default();
        for rel in changed.iter().filter_map(|p| rel_of(root, p)) {
            let is_file = root.join(&rel).is_file();
            match is_file.then(|| origin_of(root, &rel, &mut attributes)) {
                Some(Some(o)) => self.origins.insert(rel, o),
                _ => self.origins.remove(&rel),
            };
        }
    }

    /// Whether `rel` was written in this repository, as far as anything says.
    pub(crate) fn own(&self, rel: &str) -> bool {
        !self.origins.contains_key(rel)
    }

    /// Links between top-level directories, ordered by name.
    pub(crate) fn links(&self) -> Vec<EstateLink> {
        let p = &self.packages;
        let mut out: BTreeMap<(&str, &str), BTreeSet<PackageUse>> = BTreeMap::new();
        for &(a, b) in &p.dependencies {
            let (by, on) = (&p.packages[a], &p.packages[b]);
            let (from, to) = (top(&by.dir), top(&on.dir));
            if from != to && !from.is_empty() && !to.is_empty() && !by.foreign {
                out.entry((from, to)).or_default().insert(PackageUse {
                    by: if by.name.is_empty() {
                        &by.dir
                    } else {
                        &by.name
                    }
                    .clone(),
                    package: on.name.clone(),
                });
            }
        }
        out.into_iter()
            .map(|((from, to), uses)| EstateLink {
                from: from.to_string(),
                to: to.to_string(),
                uses: uses.into_iter().collect(),
            })
            .collect()
    }
}

/// The top-level directories that are repositories: those with a `.git`, in a
/// root that is not one itself. A copied tree may have lost its `.git`; then a
/// root with nothing of its own (no readme, no manifest) over two or more
/// directories that each have one is read as a folder of repositories.
fn members(root: &Path, rels: &[String]) -> BTreeSet<String> {
    let has = |dir: &Path| {
        [
            "README.md",
            "Cargo.toml",
            "package.json",
            "pyproject.toml",
            "go.mod",
        ]
        .iter()
        .any(|f| dir.join(f).is_file())
    };
    if root.join(".git").exists() {
        return BTreeSet::new();
    }
    let tops: BTreeSet<&str> = rels
        .iter()
        .filter_map(|r| r.split_once('/').map(|(t, _)| t))
        .collect();
    let pick = |f: &dyn Fn(&Path) -> bool| -> BTreeSet<String> {
        tops.iter()
            .filter(|t| f(&root.join(t)))
            .map(|t| t.to_string())
            .collect()
    };
    let git = pick(&|d| d.join(".git").exists());
    if !git.is_empty() {
        return git;
    }
    let looks = pick(&has);
    if looks.len() > 1 && !has(root) {
        looks
    } else {
        BTreeSet::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(files: &[&str]) -> (tempfile::TempDir, Vec<String>) {
        let tmp = tempfile::tempdir().unwrap();
        for f in files {
            let path = tmp.path().join(f);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let name = f.split('/').next().unwrap();
            let text = format!("[package]\nname='{name}'\n[dependencies]\nlib='1'\n");
            std::fs::write(path, text).unwrap();
        }
        (tmp, files.iter().map(|f| f.to_string()).collect())
    }

    #[test]
    fn repositories_are_told_from_the_folders_of_one() {
        let of = |files: &[&str]| -> Vec<String> {
            let (tmp, rels) = tree(files);
            members(tmp.path(), &rels).into_iter().collect()
        };
        assert_eq!(of(&["a/.git/x", "b/.git/x", "c/README.md"]), ["a", "b"]);
        assert_eq!(of(&[".git/x", "a/.git/x", "b/.git/x"]), [""; 0]);
        assert_eq!(of(&["a/README.md", "b/go.mod", "c/x.c"]), ["a", "b"]);
        assert_eq!(of(&["Cargo.toml", "a/Cargo.toml", "b/go.mod"]), [""; 0]);
        assert_eq!(of(&["a/Cargo.toml", "b/x.c"]), [""; 0]);
    }

    #[test]
    fn what_a_vendored_package_uses_is_not_the_repositorys_dependency() {
        let (tmp, rels) = tree(&["a/vendor/x/Cargo.toml", "b/Cargo.toml", "lib/Cargo.toml"]);
        let links = Tree::read(tmp.path(), &rels).links();
        let ends: Vec<_> = links.iter().map(|l| (&*l.from, &*l.to)).collect();
        assert_eq!(ends, [("b", "lib")]);
    }
}
