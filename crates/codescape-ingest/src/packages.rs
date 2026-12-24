//! What depends on what, from the manifests.
//!
//! graphicle resolves `use worker::…` or a type called `Value` by name across
//! everything it was given. In a scene of several repositories that joined
//! files that have nothing to do with one another: on the nine-repository
//! estate every one of the links between repositories was such a guess. The
//! manifests know. A package here is a `Cargo.toml` with a `[package]` or a
//! named `package.json`; a dependency is one that names another package of the
//! same tree, by path or by name (so a crate taken from crates.io whose source
//! is mapped counts).
//!
//! [`Packages::allows`] then judges the engine's links: between repositories,
//! and between Rust crates, a link needs a dependency that leads there.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use crate::withheld::slug;

/// Largest manifest read.
const MAX_BYTES: u64 = 2_000_000;

/// Where a package comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Ecosystem {
    /// `Cargo.toml`.
    Cargo,
    /// `package.json`.
    Npm,
}

/// A package whose source is in the tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Package {
    /// Name in its manifest; empty for an app that has dependencies and no name.
    pub(crate) name: String,
    /// Directory of the manifest, relative to the root (`""` for the root itself).
    pub(crate) dir: String,
    /// Which manifest it has.
    pub(crate) ecosystem: Ecosystem,
    /// A copy of another project's package.
    pub(crate) foreign: bool,
}

/// The packages of a tree and the dependencies between them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Packages {
    /// Top-level directories that are repositories of their own (none in a scene
    /// of one repository).
    pub(crate) members: BTreeSet<String>,
    /// Packages, by directory.
    pub(crate) packages: Vec<Package>,
    /// `(dependent, dependency)` as indices into `packages`.
    pub(crate) dependencies: Vec<(usize, usize)>,
    /// Every name the manifests use for a package, of this tree or from outside,
    /// and the repositories', as [`slug`]s.
    pub(crate) declared: BTreeSet<String>,
    by_dir: HashMap<(Ecosystem, String), usize>,
    /// Everything each package can reach through its dependencies.
    reach: Vec<HashSet<usize>>,
}

#[derive(Clone)]
struct Wanted {
    /// What the dependent package calls it.
    alias: String,
    name: String,
    /// Directory given by `path`, relative to the root.
    dir: Option<String>,
    /// `workspace = true`: the workspace manifest above says what it is.
    inherited: bool,
}

/// `path` as the manifest in `dir` means it, relative to the root; `None` when it
/// leads out of the tree.
pub(crate) fn inside(dir: &str, path: &str) -> Option<String> {
    let mut out = PathBuf::new();
    for c in Path::new(dir).join(path).components() {
        match c {
            Component::ParentDir if out.pop() => {}
            Component::Normal(p) => out.push(p),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(out.to_string_lossy().replace('\\', "/"))
}

pub(crate) fn top(path: &str) -> &str {
    path.split('/').next().unwrap_or("")
}

/// Whether a file name is a manifest this module reads.
pub(crate) fn is_manifest(name: &str) -> bool {
    matches!(name, "Cargo.toml" | "package.json")
}

impl Packages {
    /// Read `manifests` (paths under `root`). `members` are the top-level
    /// directories that are repositories; `foreign` says a path is a vendored copy.
    pub(crate) fn read(
        root: &Path,
        manifests: &[String],
        members: BTreeSet<String>,
        foreign: impl Fn(&str) -> bool,
    ) -> Self {
        let mut packages = Vec::new();
        let mut wanted: Vec<Vec<Wanted>> = Vec::new();
        // `[workspace.dependencies]`, by the directory of the manifest.
        let mut shared: HashMap<String, HashMap<String, Wanted>> = HashMap::new();
        let mut manifests = manifests.to_vec();
        manifests.sort();
        for rel in &manifests {
            let path = root.join(rel);
            if std::fs::metadata(&path).map_or(true, |m| m.len() > MAX_BYTES) {
                continue;
            }
            let dir = rel.rsplit_once('/').map_or("", |(d, _)| d).to_string();
            let cargo = rel.ends_with(".toml");
            let found = if cargo {
                cargo_manifest(&path, &dir, &mut shared)
            } else {
                npm_manifest(&path, &dir)
            };
            if let Some((name, deps)) = found {
                let ecosystem = if cargo {
                    Ecosystem::Cargo
                } else {
                    Ecosystem::Npm
                };
                let foreign = foreign(&dir);
                packages.push(Package {
                    name,
                    dir,
                    ecosystem,
                    foreign,
                });
                wanted.push(deps);
            }
        }
        let by_dir: HashMap<(Ecosystem, String), usize> = packages
            .iter()
            .enumerate()
            .map(|(i, p)| ((p.ecosystem, p.dir.clone()), i))
            .collect();
        let mut by_name: HashMap<(Ecosystem, &str), Vec<usize>> = HashMap::new();
        for (i, p) in packages
            .iter()
            .enumerate()
            .filter(|(_, p)| !p.name.is_empty())
        {
            by_name.entry((p.ecosystem, &p.name)).or_default().push(i);
        }
        let member = |dir: &str| members.get(top(dir));
        let mut dependencies = BTreeSet::new();
        for (i, deps) in wanted.iter().enumerate() {
            let me = &packages[i];
            for d in deps {
                let d = if d.inherited {
                    let workspace = above(&me.dir).find_map(|dir| shared.get(dir));
                    workspace.and_then(|w| w.get(&d.name)).unwrap_or(d)
                } else {
                    d
                };
                let by_path = d
                    .dir
                    .as_ref()
                    .and_then(|p| by_dir.get(&(me.ecosystem, p.clone())));
                let named = || {
                    let all = by_name.get(&(me.ecosystem, d.name.as_str()))?;
                    let near = all
                        .iter()
                        .find(|&&k| member(&packages[k].dir) == member(&me.dir));
                    // A copy in someone else's vendor folder is not what was asked for.
                    near.or_else(|| all.iter().find(|&&k| !packages[k].foreign))
                };
                if let Some(&k) = by_path.or_else(named) {
                    if k != i {
                        dependencies.insert((i, k));
                    }
                }
            }
        }
        let dependencies: Vec<(usize, usize)> = dependencies.into_iter().collect();
        let asked = wanted.iter().flatten();
        let declared = asked
            .chain(shared.values().flat_map(|w| w.values()))
            .flat_map(|w| [&w.name, &w.alias])
            .chain(packages.iter().map(|p| &p.name))
            .chain(&members)
            .map(|n| slug(n))
            .filter(|n| !n.is_empty())
            .collect();
        let reach = closure(packages.len(), &dependencies);
        Self {
            members,
            packages,
            dependencies,
            declared,
            by_dir,
            reach,
        }
    }

    /// The package a file belongs to: the nearest manifest above it.
    fn package_of(&self, ecosystem: Ecosystem, rel: &str) -> Option<usize> {
        let dir = rel.rsplit_once('/').map_or("", |(d, _)| d);
        above(dir).find_map(|d| self.by_dir.get(&(ecosystem, d.to_string())).copied())
    }

    /// A crate's tests, benches and examples are programs of their own: nothing
    /// outside the directory can use what is in it. A crate that itself lives in
    /// such a directory is a crate like any other.
    fn same_target(&self, from: &str, to: &str) -> bool {
        let dir = |p: &str| {
            let package = self.package_of(Ecosystem::Cargo, p);
            package.map_or("", |i| &self.packages[i].dir)
        };
        let kind = |p: &str| {
            let rest = p.strip_prefix(dir(p))?.trim_start_matches('/');
            let kinds = ["tests", "benches", "examples"];
            kinds.into_iter().find(|k| *k == top(rest))
        };
        kind(to).is_none_or(|k| dir(from) == dir(to) && kind(from) == Some(k))
    }

    /// Whether code in `from` can name something in `to`.
    pub(crate) fn allows(&self, from: &str, to: &str) -> bool {
        if !speaks_to(from, to) || (from.ends_with(".rs") && !self.same_target(from, to)) {
            return false;
        }
        let rust = from.ends_with(".rs") && to.ends_with(".rs");
        let ecosystem = if rust {
            Ecosystem::Cargo
        } else {
            Ecosystem::Npm
        };
        let member = |p: &str| self.members.get(top(p));
        let apart = member(from) != member(to);
        if !apart && !rust {
            return true;
        }
        match (
            self.package_of(ecosystem, from),
            self.package_of(ecosystem, to),
        ) {
            (Some(a), Some(b)) => a == b || self.reach[a].contains(&b),
            _ => !apart,
        }
    }
}

/// The language a file is written in, for who can name whom; `None` where any
/// other file might be named (documents, configuration, shaders).
pub(crate) fn family(rel: &str) -> Option<&'static str> {
    let (_, ext) = rel.rsplit_once('.')?;
    Some(match ext {
        "rs" => "rust",
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" | "vue" | "svelte" => "js",
        "py" | "pyi" => "python",
        "go" => "go",
        "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" | "cu" | "cuh" => "c",
        "sh" | "bash" | "zsh" | "fish" => "shell",
        _ => return None,
    })
}

/// Whether the language of `from` can name anything in `to` at all. graphicle
/// matches bare names over the whole corpus, so `use app` found an `app!` in a
/// test, and `launch` a shell script.
fn speaks_to(from: &str, to: &str) -> bool {
    let Some(a) = family(from) else { return true };
    // JSON belongs to JavaScript: a `tsconfig.json` gives names to paths.
    match family(to).or(to.ends_with(".json").then_some("js")) {
        Some(b) => a == b,
        None => true,
    }
}

/// `dir` and every directory above it, ending with the root (`""`).
fn above(dir: &str) -> impl Iterator<Item = &str> {
    let mut next = Some(dir);
    std::iter::from_fn(move || {
        let d = next?;
        next = match d.rsplit_once('/') {
            Some((up, _)) => Some(up),
            None if d.is_empty() => None,
            None => Some(""),
        };
        Some(d)
    })
}

fn closure(n: usize, edges: &[(usize, usize)]) -> Vec<HashSet<usize>> {
    let mut out = vec![Vec::new(); n];
    for &(a, b) in edges {
        out[a].push(b);
    }
    (0..n)
        .map(|start| {
            let mut seen = HashSet::new();
            let mut stack = out[start].clone();
            while let Some(k) = stack.pop() {
                if seen.insert(k) {
                    stack.extend(&out[k]);
                }
            }
            seen
        })
        .collect()
}

/// The dependency `key = value` of the manifest in `dir`.
fn cargo_wanted(dir: &str, key: &str, value: &serde_json::Value) -> Wanted {
    let text = |k: &str| value.get(k).and_then(|v| v.as_str());
    Wanted {
        alias: key.to_string(),
        name: text("package").unwrap_or(key).to_string(),
        dir: text("path").and_then(|p| inside(dir, p)),
        inherited: value.get("workspace").and_then(|w| w.as_bool()) == Some(true),
    }
}

fn cargo_manifest(
    path: &Path,
    dir: &str,
    shared: &mut HashMap<String, HashMap<String, Wanted>>,
) -> Option<(String, Vec<Wanted>)> {
    let doc = graphicle::cargo_introspect::load_toml(path).ok()?;
    let doc = serde_json::to_value(doc).ok()?;
    let tables = ["dependencies", "dev-dependencies", "build-dependencies"];
    if let Some(t) = doc
        .get("workspace")
        .and_then(|w| w.get("dependencies"))
        .and_then(|d| d.as_object())
    {
        let all = t.iter().map(|(k, v)| (k.clone(), cargo_wanted(dir, k, v)));
        shared.insert(dir.to_string(), all.collect());
    }
    let name = doc.get("package")?.get("name")?.as_str()?.to_string();
    let mut deps = Vec::new();
    let targets = doc.get("target").and_then(|t| t.as_object());
    let places =
        std::iter::once(&doc).chain(targets.into_iter().flat_map(|t| t.iter().map(|(_, v)| v)));
    for place in places {
        for t in tables {
            for (k, v) in place
                .get(t)
                .and_then(|d| d.as_object())
                .into_iter()
                .flatten()
            {
                deps.push(cargo_wanted(dir, k, v));
            }
        }
    }
    Some((name, deps))
}

fn npm_manifest(path: &Path, dir: &str) -> Option<(String, Vec<Wanted>)> {
    let doc: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let name = doc.get("name").and_then(|n| n.as_str()).unwrap_or("");
    let mut deps = Vec::new();
    for t in [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ] {
        for (k, v) in doc.get(t).and_then(|d| d.as_object()).into_iter().flatten() {
            let spec = v.as_str().unwrap_or("");
            let at = ["file:", "link:", "portal:"]
                .iter()
                .find_map(|kind| spec.strip_prefix(kind));
            // `"net": "npm:@org/net@^2"` is `@org/net` under another name.
            let real = spec.strip_prefix("npm:").map(|s| match s.rfind('@') {
                Some(i) if i > 0 => &s[..i],
                _ => s,
            });
            deps.push(Wanted {
                alias: k.clone(),
                name: real.unwrap_or(k).to_string(),
                dir: at.and_then(|p| inside(dir, p)),
                inherited: false,
            });
        }
    }
    // One with neither only sets options for the files beside it.
    (!name.is_empty() || !deps.is_empty()).then(|| (name.to_string(), deps))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(files: &[(&str, &str)]) -> (tempfile::TempDir, Vec<String>) {
        let tmp = tempfile::tempdir().unwrap();
        for (p, t) in files {
            std::fs::create_dir_all(tmp.path().join(p).parent().unwrap()).unwrap();
            std::fs::write(tmp.path().join(p), t).unwrap();
        }
        (tmp, files.iter().map(|(p, _)| p.to_string()).collect())
    }

    #[test]
    fn dependencies_come_from_manifests_and_bound_the_links() {
        let (tmp, files) = tree(&[
            ("app/Cargo.toml", "[workspace]\nmembers=['core']\n[workspace.dependencies]\nw = { package = 'wire', version = '1' }\n[package]\nname='app'\n[dependencies]\napp-core = { path = 'core' }\n"),
            ("app/core/Cargo.toml", "[package]\nname='app-core'\n[target.'cfg(unix)'.dependencies]\nw.workspace = true\nserde='1'\n"),
            ("app/tool/Cargo.toml", "[package]\nname='tool'\n"),
            ("lib/wire/Cargo.toml", "[package]\nname='wire'\n"),
            ("lib/vendor/serde/Cargo.toml", "[package]\nname='serde'\n"),
            ("site/package.json", "{\"name\":\"site\",\"dependencies\":{\"ui\":\"^1\",\"react\":\"19\"}}"),
            ("lib/ui/package.json", "{\"name\":\"ui\"}"),
            ("lib/broken/package.json", "{"),
        ]);
        let members = ["app", "lib", "site"].map(String::from).into();
        let p = Packages::read(tmp.path(), &files, members, |d| d.contains("vendor"));
        let named: BTreeSet<(&str, &str)> = p
            .dependencies
            .iter()
            .map(|&(a, b)| (p.packages[a].name.as_str(), p.packages[b].name.as_str()))
            .collect();
        assert_eq!(
            named,
            BTreeSet::from([("app", "app-core"), ("app-core", "wire"), ("site", "ui")]),
            "an alias is followed, a vendored serde is not what app-core asked for"
        );
        assert!(p.allows("app/core/src/a.rs", "lib/wire/src/lib.rs"));
        assert!(
            p.allows("app/src/main.rs", "lib/wire/src/lib.rs"),
            "through app-core"
        );
        assert!(
            !p.allows("lib/wire/src/lib.rs", "app/core/src/a.rs"),
            "not backwards"
        );
        assert!(
            !p.allows("app/tool/src/a.rs", "app/core/src/a.rs"),
            "crates of one repository too"
        );
        assert!(p.allows("app/core/tests/b.rs", "app/core/src/a.rs"));
        assert!(p.allows("app/core/tests/b.rs", "app/core/tests/common/mod.rs"));
        assert!(p.allows("app/core/src/a.rs", "app/core/src/tests/mod.rs"));
        for (from, to) in [
            ("app/core/src/a.rs", "app/core/tests/b.rs"),
            ("app/core/src/a.rs", "app/scripts/launch.sh"),
            ("app/core/src/a.rs", "app/web/tsconfig.json"),
            ("app/web/a.ts", "app/tools/a.py"),
        ] {
            assert!(!p.allows(from, to), "{from} cannot name {to}");
        }
        assert!(p.allows("app/web/package.json", "app/scripts/launch.sh"));
        assert!(p.allows("site/src/a.ts", "lib/ui/index.ts"));
        assert!(!p.allows("site/src/a.ts", "app/web/b.ts"));
        assert!(
            p.allows("app/web/a.ts", "app/other/b.ts"),
            "one repository, no crates: left alone"
        );
    }

    /// The dependencies found in `files`, as `(directory, directory)`.
    fn found(files: &[(&str, &str)], members: &[&str]) -> (Packages, Vec<(String, String)>) {
        let (tmp, names) = tree(files);
        let members = members.iter().map(|m| m.to_string()).collect();
        let p = Packages::read(tmp.path(), &names, members, |_| false);
        let dir = |i: usize| p.packages[i].dir.clone();
        let deps = p.dependencies.iter().map(|&(a, b)| (dir(a), dir(b)));
        let deps = deps.collect();
        (p, deps)
    }

    fn pair(a: &str, b: &str) -> (String, String) {
        (a.to_string(), b.to_string())
    }

    #[test]
    fn an_inherited_dependency_is_the_one_its_workspace_names() {
        let (_, deps) = found(
            &[
                ("a/core/Cargo.toml", "[package]\nname='core'\n"),
                ("b/core/Cargo.toml", "[package]\nname='core'\n"),
                ("c/Cargo.toml", "[workspace.dependencies]\ncore = { path = '../b/core' }\nw = { package = 'core', path = '../b/core' }\n"),
                ("c/x/Cargo.toml", "[package]\nname='x'\n[dependencies]\ncore.workspace = true\n"),
                ("c/y/Cargo.toml", "[package]\nname='y'\n[build-dependencies]\nw = { workspace = true }\n"),
                ("c/z/Cargo.toml", "[package]\nname='z'\n[dependencies]\nw = '1'\n"),
            ],
            &["a", "b", "c"],
        );
        assert_eq!(
            deps,
            [pair("c/x", "b/core"), pair("c/y", "b/core")],
            "z asks for a crate called w, not for the workspace's"
        );
    }

    #[test]
    fn a_path_out_of_the_tree_leads_nowhere_in_it() {
        let (_, deps) = found(
            &[
                ("a/Cargo.toml", "[package]\nname='a'\n[dependencies]\nx = { path = '../../b' }\ny = { path = '/b' }\n"),
                ("b/Cargo.toml", "[package]\nname='b'\n"),
            ],
            &["a", "b"],
        );
        assert_eq!(deps, []);
    }

    #[test]
    fn a_crate_kept_in_a_tests_folder_can_be_depended_on() {
        let (p, _) = found(
            &[
                ("app/Cargo.toml", "[package]\nname='app'\n[dev-dependencies]\nsupport = { path = 'tests/support' }\n"),
                ("app/tests/support/Cargo.toml", "[package]\nname='support'\n"),
                ("src/tool/Cargo.toml", "[package]\nname='tool'\n"),
            ],
            &[],
        );
        assert!(p.allows("app/src/a.rs", "app/tests/support/src/lib.rs"));
        assert!(!p.allows("app/src/a.rs", "app/tests/it.rs"));
        assert!(!p.allows("app/tests/support/src/lib.rs", "app/tests/it.rs"));
        for other in ["tests/it.rs", "benches/b.rs", "examples/e.rs"] {
            let other = format!("src/tool/{other}");
            assert!(
                !p.allows("src/tool/src/a.rs", &other),
                "{other} is below a src folder"
            );
        }
        assert!(!p.allows("src/tool/tests/it.rs", "src/tool/benches/b.rs"));
    }

    #[test]
    fn npm_dependencies_by_folder_by_another_name_and_from_an_unnamed_app() {
        let (p, deps) = found(
            &[
                (
                    "app/package.json",
                    r#"{"private":true,"dependencies":{"ui":"file:../lib/ui"}}"#,
                ),
                ("app/esm/package.json", r#"{"type":"module"}"#),
                (
                    "lib/net/package.json",
                    r#"{"name":"@org/net","peerDependencies":{"@org/ui":"*"}}"#,
                ),
                ("lib/ui/package.json", r#"{"name":"@org/ui"}"#),
                (
                    "out/package.json",
                    r#"{"name":"out","dependencies":{"q":"link:../../lib/ui","r":"1"}}"#,
                ),
                (
                    "web/package.json",
                    r#"{"name":"web","devDependencies":{"net":"npm:@org/net@^2"}}"#,
                ),
            ],
            &["app", "lib", "out", "web"],
        );
        assert_eq!(
            deps,
            [
                pair("app", "lib/ui"),
                pair("lib/net", "lib/ui"),
                pair("web", "lib/net")
            ]
        );
        assert!(p.allows("app/esm/a.js", "lib/ui/index.js"));
        assert!(p.allows("web/a.ts", "lib/ui/index.ts"), "through net");
    }

    #[test]
    fn a_copy_in_the_same_repository_is_what_was_asked_for() {
        let (tmp, names) = tree(&[
            (
                "app/Cargo.toml",
                "[package]\nname='app'\n[dependencies]\nlog='1'\n",
            ),
            ("app/vendor/log/Cargo.toml", "[package]\nname='log'\n"),
            ("lib/Cargo.toml", "[package]\nname='log'\n"),
        ]);
        let members = ["app", "lib"].map(String::from).into();
        let p = Packages::read(tmp.path(), &names, members, |d| d.contains("vendor"));
        assert_eq!(p.dependencies.len(), 1);
        assert_eq!(p.packages[p.dependencies[0].1].dir, "app/vendor/log");
    }

    #[test]
    fn loose_rust_files_and_tests_of_two_crates() {
        let (p, _) = found(
            &[
                (
                    "app/a/Cargo.toml",
                    "[package]\nname='a'\n[dependencies]\nb = { path = '../b' }\n",
                ),
                ("app/b/Cargo.toml", "[package]\nname='b'\n"),
            ],
            &["app", "lib"],
        );
        assert!(
            p.allows("app/build/x.rs", "app/build/y.rs"),
            "no crate to ask"
        );
        assert!(!p.allows("app/build/x.rs", "lib/y.rs"));
        assert!(p.allows("app/a/tests/x.rs", "app/b/src/lib.rs"));
        assert!(!p.allows("app/a/tests/x.rs", "app/b/tests/y.rs"));
    }
}
