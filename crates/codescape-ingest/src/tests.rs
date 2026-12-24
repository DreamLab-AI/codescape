//! Crate-level tests: isolation, golden fixture, incremental patching,
//! watching, the 50k-node timing run and the dogfood smoke test.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use codescape_model::{Confidence, IdInterner, Lang, NodeKind, Relation, Tier};

use super::*;

// ---------------------------------------------------------------- isolation

/// Every graphicle path this crate may name. Anything else fails the build.
const ALLOWED: &[&str] = &[
    "VERSION",
    "UPSTREAM_COMMIT",
    "affected::DEFAULT_AFFECTED_RELATIONS",
    "affected::affected_nodes",
    "build::Diagnostics",
    "build::build_from_json",
    "build::is_ast_tier",
    "build::is_file_node_label",
    "cache::grammar_fingerprint",
    "cargo_introspect::load_toml",
    "cluster::cluster",
    "detect::EncodingWarnings",
    "detect::FileType",
    "detect::IgnoreState",
    "detect::classify_file",
    "detect::is_sensitive",
    "extract::ExtractOptions",
    "extract::collect_files",
    "extract::extract",
    "extract::extract_with_report",
    "extract::get_extractor",
    "graph::Graph",
    "paths::OUT_DIR",
    "record::Attributes",
    "watch::build_excludes",
    "watch::build_gitignore",
    "watch::write_config",
];

/// graphicle modules that must never be reached from Codescape (ADR-2143 §2).
/// Spelled in pieces so this list does not match itself.
const FORBIDDEN: &[&str] = &[
    concat!("ins", "tall"),
    concat!("ho", "oks"),
    concat!("ll", "m"),
    concat!("exporters", "::", "graphdb"),
    concat!("google", "_workspace"),
    concat!("disp", "atch"),
];

/// `graphicle::<path>` uses in `src`, with the path's identifier chain.
fn graphicle_paths(src: &str) -> Vec<String> {
    let needle = concat!("graph", "icle::");
    let mut out = Vec::new();
    let mut rest = src;
    while let Some(at) = rest.find(needle) {
        let before = rest[..at].chars().next_back();
        rest = &rest[at + needle.len()..];
        if before.is_some_and(|c| c.is_alphanumeric() || c == '_') {
            continue;
        }
        let path: String = rest
            .chars()
            .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == ':')
            .collect();
        let path = path.trim_end_matches(':').to_string();
        out.push(path);
    }
    out
}

#[test]
fn only_allowlisted_graphicle_paths_are_used() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut used = BTreeSet::new();
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|e| e == "rs") {
            let text = std::fs::read_to_string(&path).unwrap();
            assert!(
                !text.contains(concat!("use graph", "icle::{")),
                "{}: grouped graphicle imports hide paths from this check",
                path.display()
            );
            for p in graphicle_paths(&text) {
                if p.is_empty() {
                    continue;
                }
                // An allowed type also allows its associated items (`Graph::new`).
                let allowed = ALLOWED.iter().any(|a| {
                    p == *a || p.strip_prefix(a).is_some_and(|rest| rest.starts_with("::"))
                });
                assert!(
                    allowed,
                    "{}: graphicle::{p} is not on the allowlist",
                    path.display()
                );
                for f in FORBIDDEN {
                    assert!(
                        !p.split("::").any(|seg| seg.starts_with(f)) && !p.starts_with(f),
                        "{}: forbidden graphicle path {p}",
                        path.display()
                    );
                }
                used.insert(p);
            }
        }
    }
    for allowed in ALLOWED {
        assert!(
            FORBIDDEN.iter().all(|f| !allowed.starts_with(f)),
            "allowlist entry {allowed} is forbidden"
        );
    }
    assert!(
        used.contains("extract::extract_with_report"),
        "the scan found nothing: {used:?}"
    );
}

#[test]
fn path_scanner_sees_every_form() {
    let src = concat!(
        "let a = graph",
        "icle::cluster::cluster(&g);\nlet b: graph",
        "icle::graph::Graph;\nnotgraph",
        "icle::x::y\n"
    );
    assert_eq!(
        graphicle_paths(src),
        vec!["cluster::cluster", "graph::Graph"]
    );
}

// ---------------------------------------------------------------- fixtures

pub(crate) fn write(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

/// A small repository with known structure in three languages, a README,
/// a gitignored directory and an excluded one.
fn fixture(root: &Path) {
    write(
        root,
        "src/lib.rs",
        "mod util;\nuse crate::util::helper;\n\npub struct Engine { n: u32 }\n\nimpl Engine {\n    pub fn new() -> Self { Engine { n: helper(1) } }\n    pub fn run(&self) -> u32 { self.step() + helper(self.n) }\n    fn step(&self) -> u32 { 2 }\n}\n\npub fn start() -> u32 { Engine::new().run() }\n",
    );
    write(
        root,
        "src/util.rs",
        "pub fn helper(x: u32) -> u32 { x + inner() }\nfn inner() -> u32 { 1 }\n",
    );
    write(
        root,
        "web/app.ts",
        "import { format } from './fmt';\nexport class App {\n  render(): string { return format(this.title()); }\n  title(): string { return 'x'; }\n}\nexport function boot(): string { return new App().render(); }\n",
    );
    write(
        root,
        "web/fmt.ts",
        "export function format(s: string): string { return s.trim(); }\n",
    );
    write(
        root,
        "py/main.py",
        "from py.tools import clean\n\nclass Runner:\n    def go(self):\n        return clean(self.name())\n    def name(self):\n        return \"n\"\n\ndef main():\n    return Runner().go()\n",
    );
    write(root, "py/tools.py", "def clean(s):\n    return s.strip()\n");
    write(root, "README.md", "# Fixture\n\nSee `start`.\n");
    write(root, ".gitignore", "gen/\n");
    write(root, "gen/skip.rs", "pub fn generated() {}\n");
    write(root, "vendor/third.rs", "pub fn vendored() {}\n");
}

fn config(root: &Path, out: &Path) -> IngestConfig {
    let mut cfg = IngestConfig::new("fixture", root, out);
    cfg.excludes = vec!["vendor/".into()];
    cfg
}

/// Every file under `root` with its size and modification time.
fn tree_state(root: &Path) -> BTreeMap<PathBuf, (u64, std::time::SystemTime)> {
    let mut out = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir).unwrap() {
            let e = e.unwrap();
            let meta = e.metadata().unwrap();
            if meta.is_dir() {
                stack.push(e.path());
            }
            out.insert(e.path(), (meta.len(), meta.modified().unwrap()));
        }
    }
    out
}

#[cfg(unix)]
fn set_read_only(root: &Path, read_only: bool) {
    use std::os::unix::fs::PermissionsExt;
    let mut dirs = vec![root.to_path_buf()];
    let mut all = Vec::new();
    while let Some(d) = dirs.pop() {
        for e in std::fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                dirs.push(p.clone());
            }
            all.push(p);
        }
        all.push(d);
    }
    for p in all {
        let mode = match (p.is_dir(), read_only) {
            (true, true) => 0o555,
            (true, false) => 0o755,
            (false, true) => 0o444,
            (false, false) => 0o644,
        };
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode)).unwrap();
    }
}

fn id_of(ing: &Ingestor, key: &str) -> u32 {
    ing.interner()
        .get(key)
        .unwrap_or_else(|| panic!("no node {key}"))
}

fn node<'a>(ing: &'a Ingestor, key: &str) -> &'a codescape_model::CodeNode {
    let id = id_of(ing, key);
    ing.snapshot()
        .node(id)
        .unwrap_or_else(|| panic!("{key} interned but not in the snapshot"))
}

fn has_edge(ing: &Ingestor, from: &str, to: &str, rel: Relation) -> bool {
    let (s, t) = (id_of(ing, from), id_of(ing, to));
    ing.snapshot()
        .edges
        .iter()
        .any(|e| e.source == s && e.target == t && e.relation == rel)
}

fn edge_keys(ing: &Ingestor) -> BTreeSet<(String, String, String)> {
    let key = |id: u32| ing.interner().key_of(id).unwrap().to_string();
    ing.snapshot()
        .edges
        .iter()
        .map(|e| {
            (
                key(e.source),
                key(e.target),
                e.relation.as_str().to_string(),
            )
        })
        .collect()
}

// ---------------------------------------------------------------- golden

#[test]
fn golden_fixture_maps_structure_and_loads_from_cache() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    let out = tmp.path().join("out");
    fixture(&root);
    let before = tree_state(&root);
    #[cfg(unix)]
    set_read_only(&root, true);

    let (ing, report) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    println!("golden report: {report:?}");
    assert!(!report.from_cache);
    assert_eq!(
        report.files, 6,
        "README, gen/ (gitignored) and vendor/ (excluded) are out"
    );
    assert_eq!(report.languages.get(&Lang::Rust), Some(&2));
    assert_eq!(report.languages.get(&Lang::TypeScript), Some(&2));
    assert_eq!(report.languages.get(&Lang::Python), Some(&2));
    assert_eq!(report.nodes, ing.snapshot().nodes.len());
    let snap = ing.snapshot();
    snap.validate().unwrap();
    assert_eq!(snap.revision, 1);
    assert_eq!(&*snap.repo, "fixture");
    for n in &snap.nodes {
        let p = n.path.as_deref().unwrap_or("");
        assert!(
            !p.ends_with(".md") && !p.starts_with("gen/") && !p.starts_with("vendor/"),
            "leaked {p}"
        );
        assert!(
            (0.0..=1.0).contains(&n.importance),
            "{} importance {}",
            n.key,
            n.importance
        );
    }
    assert!(
        snap.nodes.iter().any(|n| n.importance == 1.0),
        "betweenness is normalised to a maximum of 1"
    );

    // Kinds, labels, languages.
    assert_eq!(node(&ing, "src_lib").kind, NodeKind::File);
    assert_eq!(&*node(&ing, "src_lib").label, "lib.rs");
    assert_eq!(node(&ing, "src_lib").size, 12);
    assert_eq!(node(&ing, "src_lib_engine").kind, NodeKind::Struct);
    assert_eq!(node(&ing, "src_lib_engine_run").kind, NodeKind::Method);
    assert_eq!(&*node(&ing, "src_lib_engine_run").label, "run");
    assert_eq!(node(&ing, "src_lib_start").kind, NodeKind::Function);
    assert_eq!(node(&ing, "web_app_app").kind, NodeKind::Class);
    assert_eq!(node(&ing, "web_app_app").lang, Lang::TypeScript);
    assert_eq!(node(&ing, "py_main_runner").kind, NodeKind::Class);
    assert_eq!(node(&ing, "py_main_runner_go").kind, NodeKind::Method);
    assert_eq!(node(&ing, "web_fmt_format").kind, NodeKind::Function);

    // Spans: start lines from graphicle, ends derived from the next non-member symbol.
    let span = |k: &str| node(&ing, k).span.map(|s| (s.start_line, s.end_line));
    assert_eq!(
        span("src_lib_engine"),
        Some((4, 11)),
        "a struct spans its impl block's methods"
    );
    assert_eq!(span("src_lib_engine_run"), Some((8, 8)));
    assert_eq!(span("src_lib_start"), Some((12, 12)));
    assert_eq!(span("src_lib"), Some((1, 12)));

    // Parents and tiers: symbol → file → top-level directory.
    let lib = id_of(&ing, "src_lib");
    assert_eq!(
        node(&ing, "src_lib_engine_run").parent,
        lib,
        "methods hang off their file, not their class"
    );
    assert_eq!(node(&ing, "src_lib_start").parent, lib);
    let dir = snap.node(node(&ing, "src_lib").parent).unwrap();
    assert_eq!(dir.kind, NodeKind::Directory);
    assert_eq!(dir.tier, Tier::L0);
    assert_eq!(&*dir.label, "src");
    assert_eq!(dir.size, 2);
    assert_eq!(node(&ing, "src_lib").tier, Tier::L1);
    assert_eq!(node(&ing, "src_lib_start").tier, Tier::L2);
    assert_eq!(snap.tier_counts()[0], 3, "src, web, py");
    assert_eq!(node(&ing, "src_lib_start").cluster, dir.cluster);

    // Edges.
    assert!(has_edge(
        &ing,
        "src_lib_start",
        "src_lib_engine_run",
        Relation::Calls
    ));
    assert!(has_edge(
        &ing,
        "src_lib_engine",
        "src_lib_engine_run",
        Relation::Method
    ));
    assert!(has_edge(
        &ing,
        "py_main_runner_go",
        "py_tools_clean",
        Relation::Calls
    ));
    assert!(has_edge(&ing, "web_app", "web_fmt", Relation::ImportsFrom));
    assert!(has_edge(
        &ing,
        "web_app_app_render",
        "web_fmt_format",
        Relation::Calls
    ));
    assert!(
        has_edge(&ing, "src_lib", "src_lib_engine_run", Relation::Contains),
        "synthetic file → method containment"
    );
    let inferred = snap
        .edges
        .iter()
        .find(|e| {
            e.source == id_of(&ing, "src_lib_engine_new")
                && e.target == id_of(&ing, "src_util_helper")
        })
        .unwrap();
    assert_eq!(inferred.confidence, Confidence::Inferred);
    let mut seen = HashSet::new();
    for e in &snap.edges {
        assert!(
            seen.insert((e.source, e.target, e.relation.clone())),
            "duplicate edge {e:?}"
        );
        assert_eq!(e.weight, 1.0);
    }

    // Communities.
    assert!(report.communities > 1, "{} communities", report.communities);
    assert!(snap
        .nodes
        .iter()
        .filter(|n| n.kind != NodeKind::Directory)
        .all(|n| n.community != 0));
    assert_eq!(
        node(&ing, "src_lib").community,
        node(&ing, "src_lib_start").community
    );

    // Queries.
    assert_eq!(ing.file_id("src/lib.rs"), Some(lib));
    assert_eq!(ing.file_id("./src/lib.rs"), Some(lib));
    assert_eq!(ing.file_id("README.md"), None);
    assert_eq!(
        ing.search("engine", 3).first().map(|h| h.0),
        Some(id_of(&ing, "src_lib_engine"))
    );
    assert_eq!(ing.search("lib.rs", 3).first().map(|h| h.0), Some(lib));
    let callers = ing.neighbors(
        id_of(&ing, "src_lib_engine_run"),
        Some(&[Relation::Calls]),
        true,
        false,
    );
    assert_eq!(
        callers,
        vec![(id_of(&ing, "src_lib_start"), Relation::Calls)]
    );
    let affected = ing.affected(id_of(&ing, "src_util_helper"), 3);
    let depth_of = |k: &str| {
        affected
            .iter()
            .find(|(n, _)| *n == id_of(&ing, k))
            .map(|&(_, d)| d)
    };
    assert_eq!(depth_of("src_lib_engine_run"), Some(1), "{affected:?}");
    assert_eq!(depth_of("src_lib_start"), Some(2), "{affected:?}");
    assert_eq!(depth_of("web_fmt_format"), None);
    let path = ing
        .shortest_path(id_of(&ing, "src_lib_start"), id_of(&ing, "src_util_inner"))
        .unwrap();
    assert_eq!(path.len(), 4, "start → new|run → helper → inner: {path:?}");
    assert_eq!(path.first(), Some(&id_of(&ing, "src_lib_start")));
    let bfs = ing.bfs_from(id_of(&ing, "src_lib_start"), 1);
    assert_eq!(bfs[0], (id_of(&ing, "src_lib_start"), 0.0, 0));
    assert!(bfs.contains(&(
        id_of(&ing, "src_lib_engine_run"),
        1.0,
        id_of(&ing, "src_lib_start") as i32
    )));
    assert!(bfs.iter().all(|&(_, d, _)| d <= 1.0));

    // Explain.
    let why = ing.explain(id_of(&ing, "src_lib_start"), 1_000).unwrap();
    assert_eq!(why.snippets.len(), 1);
    assert_eq!(
        why.snippets[0].text,
        "pub fn start() -> u32 { Engine::new().run() }"
    );
    assert_eq!(why.snippets[0].path, "src/lib.rs");
    assert!(
        why.summary
            .starts_with("function `start` at src/lib.rs:12-12 (rust)."),
        "{}",
        why.summary
    );
    assert!(why.summary.contains("Top callees: "), "{}", why.summary);
    assert!(
        why.summary.contains("Inside file `lib.rs`"),
        "{}",
        why.summary
    );
    assert_eq!(
        why.summary,
        ing.explain(id_of(&ing, "src_lib_start"), 1_000)
            .unwrap()
            .summary,
        "deterministic"
    );
    let short = ing.explain(id_of(&ing, "src_lib_engine"), 20).unwrap();
    assert!(short.snippets[0].text.chars().count() <= 20);
    assert_eq!(short.snippets[0].text, "pub struct Engine {");
    assert!(matches!(
        ing.explain(9_999_999, 10),
        Err(IngestError::UnknownNode(_))
    ));

    // The repository was not written, and the second open comes from the cache.
    let first_keys: BTreeSet<String> = snap.nodes.iter().map(|n| n.key.to_string()).collect();
    let first_edges = edge_keys(&ing);
    drop(ing);
    let (again, report2) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    assert!(report2.from_cache, "{report2:?}");
    assert_eq!(report2.files, report.files);
    assert_eq!(report2.nodes, report.nodes);
    assert_eq!(
        again
            .snapshot()
            .nodes
            .iter()
            .map(|n| n.key.to_string())
            .collect::<BTreeSet<_>>(),
        first_keys
    );
    assert_eq!(edge_keys(&again), first_edges);
    again.snapshot().validate().unwrap();

    // A changed configuration invalidates the cache.
    let mut cfg = config(&root, &out);
    cfg.include_docs = true;
    let (docs, report3) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    assert!(!report3.from_cache);
    assert_eq!(report3.files, 7, "README joins with include_docs");
    assert!(docs
        .snapshot()
        .nodes
        .iter()
        .any(|n| n.kind == NodeKind::Document));

    #[cfg(unix)]
    set_read_only(&root, false);
    assert_eq!(
        tree_state(&root),
        before,
        "the repository root must never be written"
    );
    assert!(out.join(".graphicle/graph.json").is_file());
    assert!(out.join(".graphicle/.graphicle_build.json").is_file());
}

/// Files with no extractor are counted by extension; what the graph leaves out on
/// purpose (ignored, excluded, hidden, prose, images) is not.
#[test]
fn coverage_counts_files_that_were_not_mapped() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    write(&root, "src/lib.rs", "pub fn a() {}\n");
    write(&root, "xr/player.gd", "extends Node\nfunc go():\n\tpass\n");
    write(&root, "xr/ui/HUD.GD", "extends Node\n");
    write(&root, "bin/run", "#!/bin/bash\nstart() { echo; }\nstart\n");
    write(&root, "bin/secret-run", "#!/bin/bash\necho\n");
    write(&root, "nix/shell.nix", "{ }\n");
    write(&root, "xr/player.gd.uid", "uid://x\n");
    write(&root, "data/a.csv", "1,2\n");
    write(&root, "README.md", "# hello\n");
    write(&root, "docs/shot.png", "png");
    write(&root, "LICENSE-MIT", "Permission is granted\n");
    write(&root, "gen/made.gd", "extends Node\n");
    write(&root, "vendor/dep.gd", "extends Node\n");
    write(&root, ".hidden/x.gd", "extends Node\n");
    write(&root, "node_modules/p/x.nix", "{ }\n");
    write(&root, ".gitignore", "gen/\n");
    let mut cfg = config(&root, &tmp.path().join("out"));
    cfg.excludes = vec!["vendor/".into()];
    let expect = |c: &Coverage| {
        assert_eq!(c.indexed, 5);
        assert_eq!(
            c.by_extension,
            BTreeMap::from([(".csv".to_string(), 1), (".uid".to_string(), 1)])
        );
        assert_eq!(c.unsupported, 2);
    };
    let (_, report) = Ingestor::open(cfg.clone(), IdInterner::new(1)).unwrap();
    expect(&report.coverage);
    let (_, again) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    assert!(again.from_cache);
    expect(&again.coverage);
}

/// The endpoints and relation of every link between two top-level directories.
fn crossings(ing: &Ingestor) -> BTreeSet<(String, String)> {
    let s = ing.snapshot();
    let idx = s.index();
    let path = |id: u32| s.nodes[idx[&id]].path.clone();
    s.edges
        .iter()
        .filter_map(|e| Some((path(e.source)?.to_string(), path(e.target)?.to_string())))
        .filter(|(a, b)| a.split('/').next() != b.split('/').next())
        .collect()
}

#[test]
fn an_estate_links_repositories_by_their_manifests() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("estate");
    for repo in ["app", "wire", "other"] {
        std::fs::create_dir_all(root.join(repo).join(".git")).unwrap();
    }
    write(
        &root,
        "app/Cargo.toml",
        "[package]\nname='app'\n[dependencies]\nwire='1'\n",
    );
    write(
        &root,
        "app/src/main.rs",
        "use wire::Frame;\nuse worker::spawn;\nfn main() { let f = Frame::new(); spawn(); }\n",
    );
    write(&root, "wire/Cargo.toml", "[package]\nname='wire'\n");
    write(
        &root,
        "wire/src/lib.rs",
        "pub struct Frame;\nimpl Frame { pub fn new() -> Self { Frame } }\n",
    );
    write(&root, "other/Cargo.toml", "[package]\nname='other'\n");
    write(&root, "other/src/worker.rs", "pub fn spawn() {}\n");
    write(&root, "other/src/lib.rs", "pub mod worker;\n");
    write(
        &root,
        "other/web/a.ts",
        "import axios from 'axios';\nimport fs from 'node:fs';\nexport const a = axios;\n",
    );
    let cfg = config(&root, &tmp.path().join("out"));
    let (mut ing, _) = Ingestor::open(cfg.clone(), IdInterner::new(1)).unwrap();
    let estate = ing.estate();
    assert_eq!(estate.repositories, ["app", "other", "wire"]);
    assert_eq!(estate.links.len(), 1);
    assert_eq!(
        (&*estate.links[0].from, &*estate.links[0].to),
        ("app", "wire")
    );
    let stray = |ing: &Ingestor| -> Vec<(String, String)> {
        crossings(ing)
            .into_iter()
            .filter(|(a, b)| !(a.starts_with("app/") && b.starts_with("wire/")))
            .collect()
    };
    assert_eq!(stray(&ing), []);
    for n in &ing.snapshot().nodes {
        if let Some(p) = n.path.as_deref().filter(|_| n.kind != NodeKind::Directory) {
            assert!(root.join(p).is_file(), "{p} is not a file");
        }
    }
    // The same rules on a live edit, and when the manifest itself changes.
    write(
        &root,
        "app/src/main.rs",
        "use worker::spawn;\nfn main() { spawn(); }\nfn more() {}\n",
    );
    ing.apply_changed(&["app/src/main.rs".into()])
        .unwrap()
        .unwrap();
    assert_eq!(stray(&ing), []);
    write(
        &root,
        "app/Cargo.toml",
        "[package]\nname='app'\n[dependencies]\nother={path='../other'}\n",
    );
    assert!(!ing.links_stale());
    assert!(ing
        .apply_changed(&["app/Cargo.toml".into()])
        .unwrap()
        .is_none());
    assert!(
        ing.links_stale(),
        "nothing to draw yet, but a recompute is due"
    );
    let links = ing.estate().links;
    assert_eq!((links.len(), &*links[0].to), (1, "other"));
    ing.recompute_analytics().unwrap();
    assert!(!ing.links_stale());
    assert!(stray(&ing).iter().all(|(_, b)| b.starts_with("other/")));
}

#[test]
fn library_code_is_kept_but_leads_no_community() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    fixture(&root);
    let calls: String = (0..60)
        .map(|i| format!("function f{i}(){{f{}()}}", (i + 1) % 60))
        .collect();
    write(&root, "web/lib.min.js", &calls);
    let cfg = config(&root, &tmp.path().join("out"));
    let (mut ing, _) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    let check = |ing: &Ingestor| {
        let file = ing.file_id("web/lib.min.js").expect("still mapped");
        assert_eq!(ing.estate().origins.get(&file), Some(&Origin::Minified));
        let inside: Vec<_> = ing
            .snapshot()
            .nodes
            .iter()
            .filter(|n| n.path.as_deref() == Some("web/lib.min.js"))
            .collect();
        assert!(inside.len() > 50, "{} nodes", inside.len());
        assert!(inside.iter().all(|n| n.community == 0));
        assert!(!ing.search("f42", 3).is_empty(), "and can be found");
    };
    check(&ing);
    assert!(ing
        .snapshot()
        .nodes
        .iter()
        .filter(|n| n.path.as_deref() == Some("web/lib.min.js"))
        .all(|n| n.importance == 0.0));
    write(
        &root,
        "web/lib.min.js",
        &format!("{calls}function g(){{f1()}}"),
    );
    ing.apply_changed(&["web/lib.min.js".into()])
        .unwrap()
        .unwrap();
    check(&ing);
}

#[test]
fn a_script_run_by_its_path_is_linked_whatever_its_language() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("estate");
    for repo in ["app", "tools"] {
        std::fs::create_dir_all(root.join(repo).join(".git")).unwrap();
    }
    write(&root, "app/ci/gen.py", "def launch():\n    pass\n");
    write(&root, "app/web/b.ts", "export const b = 1;\n");
    write(&root, "tools/pack.js", "function pack() {}\n");
    write(
        &root,
        "app/ci/run.sh",
        "#!/bin/bash\npython3 gen.py\nnode ../../tools/pack.js\nlaunch\npack\n",
    );
    let cfg = config(&root, &tmp.path().join("out"));
    let (mut ing, _) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    let out_of = |ing: &Ingestor| -> BTreeSet<String> {
        let s = ing.snapshot();
        let idx = s.index();
        let from = |id: u32| s.nodes[idx[&id]].path.as_deref() == Some("app/ci/run.sh");
        let links = s.edges.iter().filter(|e| from(e.source) && !from(e.target));
        links
            .map(|e| s.nodes[idx[&e.target]].label.to_string())
            .collect()
    };
    let want = BTreeSet::from(["gen.py".to_string(), "pack.js".to_string()]);
    assert_eq!(out_of(&ing), want);
    let text = std::fs::read_to_string(root.join("app/ci/run.sh")).unwrap();
    write(&root, "app/ci/run.sh", &format!("{text}go() {{ :; }}\n"));
    ing.apply_changed(&["app/ci/run.sh".into()])
        .unwrap()
        .unwrap();
    ing.recompute_analytics().unwrap();
    assert_eq!(out_of(&ing), want, "and once an edit has settled");
}

/// Run `f` on a thread of its own; `None` when it has not come back in ten seconds.
#[cfg(unix)]
fn in_time<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || tx.send(f()));
    rx.recv_timeout(Duration::from_secs(10)).ok()
}

#[cfg(unix)]
fn pipe(path: &Path) {
    let made = std::process::Command::new("mkfifo").arg(path).status();
    assert!(made.unwrap().success());
}

/// Opening a pipe waits for a writer, for ever if none comes.
#[cfg(unix)]
#[test]
fn a_pipe_named_like_source_is_not_opened() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    fixture(&root);
    pipe(&root.join("src/cold.js"));
    let cfg = config(&root, &tmp.path().join("out"));
    let opened = in_time(move || Ingestor::open(cfg, IdInterner::new(1)).unwrap().0);
    let mut ing = opened.expect("a cold read ends");
    assert!(ing.file_id("src/cold.js").is_none());
    write(&root, "src/was.js", "function a() {}\n");
    ing.apply_changed(&["src/was.js".into()]).unwrap().unwrap();
    std::fs::remove_file(root.join("src/was.js")).unwrap();
    pipe(&root.join("src/was.js"));
    pipe(&root.join("src/live.js"));
    let ing = in_time(move || {
        let changed = ["src/live.js".into(), "src/was.js".into()];
        ing.apply_changed(&changed).unwrap();
        ing
    });
    let ing = ing.expect("and a live one");
    assert!(ing.file_id("src/live.js").is_none() && ing.file_id("src/was.js").is_none());
}

#[test]
fn a_godot_client_is_mapped_and_follows_edits() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    fixture(&root);
    write(
        &root,
        "xr/project.godot",
        "[application]\nrun/main_scene=\"res://main.tscn\"\n",
    );
    write(
        &root,
        "xr/main.tscn",
        "[ext_resource path=\"res://hud.gd\" id=\"1\"]\n",
    );
    write(
        &root,
        "xr/hud.gd",
        "class_name Hud\nextends Node\nfunc show_it():\n\tpass\n",
    );
    write(
        &root,
        "xr/app.gd",
        "extends Node\nfunc go():\n\tHud.show_it()\n",
    );
    write(&root, "deploy/secrets.toml", "a = 1\n");
    let cfg = config(&root, &tmp.path().join("out"));
    let (mut ing, first) = Ingestor::open(cfg.clone(), IdInterner::new(1)).unwrap();
    assert_eq!(first.languages.get(&Lang::GdScript), Some(&2));
    assert_eq!(node(&ing, "file:xr/hud.gd").kind, NodeKind::File);
    assert_eq!(node(&ing, "file:xr/hud.gd").size, 4);
    assert_eq!(
        node(&ing, "file:xr/hud.gd#show_it").kind,
        NodeKind::Function
    );
    assert!(has_edge(
        &ing,
        "file:xr/app.gd#go",
        "file:xr/hud.gd#show_it",
        Relation::Calls
    ));
    assert!(has_edge(
        &ing,
        "file:xr/main.tscn",
        "file:xr/hud.gd",
        Relation::ImportsFrom
    ));
    assert!(ing.file_id("deploy/secrets.toml").is_none());
    let id = id_of(&ing, "file:xr/hud.gd");

    write(
        &root,
        "xr/hud.gd",
        "class_name Hud\nextends Node\nfunc show_it():\n\tpass\nfunc hide_it():\n\tshow_it()\n",
    );
    ing.apply_changed(&["xr/hud.gd".into()]).unwrap().unwrap();
    assert_eq!(id_of(&ing, "file:xr/hud.gd"), id);
    assert!(has_edge(
        &ing,
        "file:xr/hud.gd#hide_it",
        "file:xr/hud.gd#show_it",
        Relation::Calls
    ));
    assert!(
        has_edge(
            &ing,
            "file:xr/app.gd#go",
            "file:xr/hud.gd#show_it",
            Relation::Calls
        ),
        "a caller in another file is kept"
    );
    std::fs::remove_file(root.join("xr/hud.gd")).unwrap();
    ing.apply_changed(&["xr/hud.gd".into()]).unwrap().unwrap();
    assert!(ing.file_id("xr/hud.gd").is_none());
    ing.recompute_analytics().unwrap();
    assert!(ing.file_id("xr/app.gd").is_some());
    let live = edge_keys(&ing);
    let (again, report) = Ingestor::open(cfg, ing.interner().clone()).unwrap();
    assert!(report.from_cache);
    assert_eq!(edge_keys(&again), live);
}

/// git keeps two ignore lists graphicle does not read: a repository's own
/// `info/exclude`, for files that stay on one machine.
#[test]
fn what_git_excludes_locally_is_not_mapped() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, out) = (tmp.path().join("estate"), tmp.path().join("out"));
    write(&root, "a/.git/info/exclude", "local.toml\n/private/\n");
    write(&root, "a/local.toml", "x = 1\n");
    write(&root, "a/private/notes.rs", "pub fn notes() {}\n");
    write(&root, "a/src/lib.rs", "pub fn kept() {}\n");
    // Another repository's list does not reach here.
    write(&root, "b/.git/HEAD", "ref: refs/heads/main\n");
    write(&root, "b/local.toml", "x = 1\n");

    let mut cfg = config(&root, &out);
    cfg.show_config_files = true;
    let (mut ing, _) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    let paths = |ing: &Ingestor| -> BTreeSet<String> {
        ing.snapshot()
            .nodes
            .iter()
            .filter(|n| n.kind == NodeKind::File)
            .filter_map(|n| n.path.as_deref().map(str::to_string))
            .collect()
    };
    assert_eq!(
        paths(&ing),
        BTreeSet::from(["a/src/lib.rs".to_string(), "b/local.toml".to_string()])
    );
    // Nor on a live edit.
    write(&root, "a/local.toml", "x = 2\n");
    write(&root, "a/private/more.rs", "pub fn more() {}\n");
    ing.apply_changed(&[root.join("a/local.toml"), root.join("a/private/more.rs")])
        .unwrap();
    assert_eq!(paths(&ing).len(), 2);
}

#[test]
fn open_rejects_bad_configuration() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    fixture(&root);
    let inside = IngestConfig::new("x", &root, root.join("out"));
    assert!(matches!(
        Ingestor::open(inside, IdInterner::new(1)),
        Err(IngestError::Config(_))
    ));
    assert!(
        !root.join("out").exists(),
        "a rejected out_dir was created inside the repository"
    );
    let mut bad = IngestConfig::new("x", &root, tmp.path().join("out"));
    bad.leiden_resolution = 0.0;
    assert!(matches!(
        Ingestor::open(bad, IdInterner::new(1)),
        Err(IngestError::Config(_))
    ));
    let missing = IngestConfig::new("x", tmp.path().join("nope"), tmp.path().join("out"));
    assert!(matches!(
        Ingestor::open(missing, IdInterner::new(1)),
        Err(IngestError::Io { .. })
    ));
}

// ---------------------------------------------------------------- incremental

#[test]
fn apply_changed_patches_only_the_touched_files() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    let out = tmp.path().join("out");
    fixture(&root);
    let (mut ing, _) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    let before = ing.snapshot().clone();

    // Unchanged content: nothing to report, revision stays.
    assert_eq!(
        ing.apply_changed(&[PathBuf::from("src/util.rs")]).unwrap(),
        None
    );
    assert_eq!(ing.snapshot().revision, 1);

    // A new function and a new call in one file.
    write(&root, "src/util.rs", "pub fn helper(x: u32) -> u32 { x + inner() + extra() }\nfn inner() -> u32 { 1 }\npub fn extra() -> u32 { inner() }\n");
    let delta = ing
        .apply_changed(&[root.join("src/util.rs")])
        .unwrap()
        .expect("a delta");
    assert_eq!((delta.from_revision, delta.to_revision), (1, 2));
    assert_eq!(delta.changed_paths, vec!["src/util.rs".to_string()]);
    assert_eq!(ing.snapshot().revision, 2);
    let extra = id_of(&ing, "src_util_extra");
    let added = delta
        .added_nodes
        .iter()
        .find(|n| n.id == extra)
        .expect("extra() added");
    assert_eq!(added.kind, NodeKind::Function);
    assert_eq!(added.parent, id_of(&ing, "src_util"));
    assert_ne!(
        added.community, 0,
        "a new node joins its neighbours' community"
    );
    assert!(delta
        .added_edges
        .iter()
        .any(|e| e.source == id_of(&ing, "src_util_helper")
            && e.target == extra
            && e.relation == Relation::Calls));
    for n in delta.changed_nodes.iter().chain(&delta.added_nodes) {
        let p = n.path.as_deref().unwrap_or("");
        assert!(
            p == "src/util.rs" || n.kind == NodeKind::Directory,
            "untouched file node in delta: {} ({p})",
            n.key
        );
    }
    // Cross-file edges into the patched file survive.
    assert!(has_edge(
        &ing,
        "src_lib_engine_new",
        "src_util_helper",
        Relation::Calls
    ));
    // The delta reproduces the stored snapshot exactly.
    let mut replay = before.clone();
    delta.apply(&mut replay).unwrap();
    assert_eq!(&replay, ing.snapshot());
    ing.snapshot().validate().unwrap();
    assert_eq!(ing.search("extra", 1).first().map(|h| h.0), Some(extra));

    // Deleting a file removes its nodes and every edge into them.
    std::fs::remove_file(root.join("py/tools.py")).unwrap();
    let tools = id_of(&ing, "py_tools");
    let clean = id_of(&ing, "py_tools_clean");
    let delta = ing
        .apply_changed(&[PathBuf::from("py/tools.py")])
        .unwrap()
        .expect("a delta");
    assert!(delta.removed_nodes.contains(&tools) && delta.removed_nodes.contains(&clean));
    assert!(ing.snapshot().node(clean).is_none());
    assert!(ing
        .snapshot()
        .edges
        .iter()
        .all(|e| e.target != clean && e.source != clean));
    assert_eq!(ing.file_id("py/tools.py"), None);
    assert_eq!(ing.snapshot().revision, 3);

    // A new file appears with a file node under its directory.
    write(&root, "web/extra.ts", "import { format } from './fmt';\nexport function shout(s: string): string { return format(s) + '!'; }\n");
    let delta = ing
        .apply_changed(&[PathBuf::from("web/extra.ts")])
        .unwrap()
        .expect("a delta");
    let file = ing.file_id("web/extra.ts").expect("file node");
    assert!(delta.added_nodes.iter().any(|n| n.id == file));
    assert!(has_edge(
        &ing,
        "web_extra_shout",
        "web_fmt_format",
        Relation::Calls
    ));

    // Ignored, excluded, unsupported and outside paths are skipped.
    write(&root, "gen/new.rs", "pub fn g() {}\n");
    write(&root, "vendor/new.rs", "pub fn v() {}\n");
    write(&root, "notes.md", "# notes\n");
    assert_eq!(
        ing.apply_changed(&[
            PathBuf::from("gen/new.rs"),
            PathBuf::from("vendor/new.rs"),
            PathBuf::from("notes.md"),
            PathBuf::from("/etc/hosts")
        ])
        .unwrap(),
        None
    );

    // The live preview around the patched files (TS and Rust), before the
    // settle re-assembles the corpus: compared with the exact result below.
    let around = |i: &Ingestor| {
        let ext: HashSet<u32> = i
            .snapshot()
            .nodes
            .iter()
            .filter(|n| n.kind == NodeKind::External)
            .map(|n| n.id)
            .collect();
        let key = |id: u32| i.interner().key_of(id).unwrap().to_string();
        i.snapshot()
            .edges
            .iter()
            .filter(|e| !ext.contains(&e.source) && !ext.contains(&e.target))
            .map(|e| {
                (
                    key(e.source),
                    key(e.target),
                    e.relation.as_str().to_string(),
                )
            })
            .filter(|(s, t, _)| {
                ["src_util", "web_extra"]
                    .iter()
                    .any(|p| s.starts_with(p) || t.starts_with(p))
            })
            .collect::<BTreeSet<_>>()
    };
    let preview = around(&ing);
    assert!(preview.len() > 5, "{preview:?}");

    // Analytics recompute: stable labels, revision + 1.
    let rev = ing.snapshot().revision;
    let (delta, retained) = ing.recompute_analytics().unwrap();
    assert_eq!((delta.from_revision, delta.to_revision), (rev, rev + 1));
    assert_eq!(ing.snapshot().revision, rev + 1);
    assert!(
        retained > 0.5,
        "stable matching keeps most labels: {retained}"
    );
    ing.snapshot().validate().unwrap();
    let settled = around(&ing);
    assert_eq!(
        preview.difference(&settled).collect::<Vec<_>>(),
        Vec::<&(String, String, String)>::new(),
        "preview edges the exact build lacks"
    );
    for (s, t, rel) in settled.difference(&preview) {
        assert!(
            rel.starts_with("imports"),
            "preview missed {s} -{rel}-> {t}"
        );
    }

    // A directory moved: one path for where it was, one for where it went.
    let old_app = id_of(&ing, "web_app");
    std::fs::rename(root.join("web"), root.join("webapp")).unwrap();
    let delta = ing
        .apply_changed(&[root.join("web"), root.join("webapp")])
        .unwrap()
        .expect("a delta");
    assert!(delta.removed_nodes.contains(&old_app));
    assert_eq!(ing.file_id("web/app.ts"), None);
    let moved = ing.file_id("webapp/app.ts").expect("moved file indexed");
    assert!(delta.added_nodes.iter().any(|n| n.id == moved));
    ing.recompute_analytics().unwrap();

    // Live patches + settle converge on exactly what a cold build produces.
    let (cold, cold_report) = Ingestor::open(
        config(&root, &tmp.path().join("out-cold")),
        IdInterner::new(1),
    )
    .unwrap();
    assert!(!cold_report.from_cache);
    let keys = |i: &Ingestor| {
        i.snapshot()
            .nodes
            .iter()
            .map(|n| n.key.to_string())
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(keys(&ing), keys(&cold));
    assert_eq!(edge_keys(&ing), edge_keys(&cold));
    let spans = |i: &Ingestor| {
        i.snapshot()
            .nodes
            .iter()
            .map(|n| {
                (
                    n.key.to_string(),
                    n.span.map(|s| (s.start_line, s.end_line)),
                    n.kind.as_str().to_string(),
                    n.size,
                )
            })
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(spans(&ing), spans(&cold));

    // The settle refreshed graph.json: a reopen of the patched tree is a cache hit.
    drop(ing);
    let (_, reopened) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    assert!(reopened.from_cache, "{reopened:?}");

    assert!(
        !root.join(".graphicle").exists(),
        "graphicle wrote into the repository"
    );
}

// ---------------------------------------------------------------- watch

#[test]
fn watcher_batches_filters_and_stops_on_drop() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    let out = tmp.path().join("out");
    fixture(&root);
    let (mut ing, _) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    let (tx, rx) = crossbeam_channel::unbounded();
    let handle = ing.watch(tx).unwrap();
    assert!(handle.is_running());
    std::thread::sleep(Duration::from_millis(200));
    let started = Instant::now();
    write(&root, "src/fresh.rs", "pub fn fresh() {}\n");
    write(&root, "src/fresh2.rs", "pub fn fresh2() {}\n");
    write(&root, "NOTES.md", "# no\n");
    write(&root, "gen/x.rs", "pub fn x() {}\n");
    write(&root, "vendor/y.rs", "pub fn y() {}\n");
    let mut got = BTreeSet::new();
    while got.len() < 2 && started.elapsed() < Duration::from_secs(5) {
        if let Ok(batch) = rx.recv_timeout(Duration::from_millis(500)) {
            got.extend(batch);
        }
    }
    let canon = root.canonicalize().unwrap();
    assert!(got.contains(&canon.join("src/fresh.rs")), "{got:?}");
    assert!(got.contains(&canon.join("src/fresh2.rs")), "{got:?}");
    assert!(
        got.iter().all(|p| p.extension().is_some_and(|e| e == "rs")
            && !p.starts_with(canon.join("gen"))
            && !p.starts_with(canon.join("vendor"))),
        "{got:?}"
    );
    let latency = started.elapsed();
    println!("watch: first batch after {latency:?} (debounce {DEBOUNCE:?})");
    assert!(latency >= DEBOUNCE, "batches wait for the debounce window");

    // A directory moved in from outside the root is one event for the
    // directory; applying the batch indexes the files below it.
    write(tmp.path(), "outside/moved/q.rs", "pub fn q() {}\n");
    std::fs::rename(tmp.path().join("outside/moved"), root.join("moved")).unwrap();
    let mut moved = Vec::new();
    let t = Instant::now();
    while !moved.contains(&canon.join("moved")) && t.elapsed() < Duration::from_secs(5) {
        if let Ok(batch) = rx.recv_timeout(Duration::from_millis(500)) {
            moved.extend(batch);
        }
    }
    assert!(moved.contains(&canon.join("moved")), "{moved:?}");
    ing.apply_changed(&moved).unwrap().expect("a delta");
    assert!(ing.file_id("moved/q.rs").is_some());

    drop(handle);
    match rx.recv_timeout(Duration::from_secs(2)) {
        Err(crossbeam_channel::RecvTimeoutError::Disconnected) => {}
        other => panic!("watcher still alive after drop: {other:?}"),
    }

    // With a bounded channel nobody drains, dropping the handle still returns.
    let (tx, _rx_full) = crossbeam_channel::bounded(1);
    let handle = ing.watch(tx).unwrap();
    std::thread::sleep(Duration::from_millis(200));
    for i in 0..3 {
        write(&root, &format!("src/burst{i}.rs"), "pub fn b() {}\n");
        std::thread::sleep(DEBOUNCE * 2);
    }
    let (done_tx, done_rx) = crossbeam_channel::bounded(1);
    std::thread::spawn(move || {
        drop(handle);
        let _ = done_tx.send(());
    });
    assert!(
        done_rx.recv_timeout(Duration::from_secs(3)).is_ok(),
        "dropping the handle hung on a full channel"
    );
}

/// An unreadable subdirectory (the agentbox `profiles/*/workspace/.tmp`
/// case, made visible here) must not stop the watcher: it is skipped, and
/// ignored, excluded and noise trees are never registered at all.
#[cfg(unix)]
#[test]
fn watcher_skips_unreadable_and_ignored_subtrees() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    let out = tmp.path().join("out");
    fixture(&root);
    write(&root, "locked/inner/secret.rs", "pub fn s() {}\n");
    write(&root, "node_modules/pkg/index.ts", "export const x = 1;\n");
    let locked = root.join("locked");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    // Restores the mode however the test ends, so the tempdir can be removed.
    struct Unlock(PathBuf);
    impl Drop for Unlock {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
        }
    }
    let _unlock = Unlock(locked.clone());
    if std::fs::read_dir(&locked).is_ok() {
        println!("skipped: running with privileges that ignore directory permissions (root)");
        return;
    }

    let (ing, report) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    assert_eq!(
        report.files, 6,
        "the cold walk skips the unreadable subtree too"
    );
    let (tx, rx) = crossbeam_channel::unbounded();
    let handle = ing
        .watch(tx)
        .expect("an unreadable subtree must not fail the watcher");
    let canon = root.canonicalize().unwrap();
    assert!(handle.is_watching(&canon));
    assert!(handle.is_watching(&canon.join("src")));
    assert!(
        !handle.is_watching(&canon.join("locked")),
        "unwatchable directory skipped"
    );
    for skipped in ["gen", "vendor", "node_modules", "node_modules/pkg"] {
        assert!(
            !handle.is_watching(&canon.join(skipped)),
            "{skipped} registered"
        );
    }
    assert_eq!(handle.watched_dirs(), 4, "repo, src, web, py");

    std::thread::sleep(Duration::from_millis(200));
    write(&root, "src/sibling.rs", "pub fn sibling() {}\n");
    let mut got = Vec::new();
    let t = Instant::now();
    while !got.contains(&canon.join("src/sibling.rs")) && t.elapsed() < Duration::from_secs(5) {
        if let Ok(batch) = rx.recv_timeout(Duration::from_millis(500)) {
            got.extend(batch);
        }
    }
    assert!(got.contains(&canon.join("src/sibling.rs")), "{got:?}");

    // A directory created later is registered when its event arrives.
    write(&root, "extra/deep/new.rs", "pub fn n() {}\n");
    let t = Instant::now();
    while !handle.is_watching(&canon.join("extra/deep")) && t.elapsed() < Duration::from_secs(5) {
        let _ = rx.recv_timeout(Duration::from_millis(200));
    }
    assert!(handle.is_watching(&canon.join("extra/deep")));
    write(&root, "extra/deep/later.rs", "pub fn l() {}\n");
    let mut got = Vec::new();
    let t = Instant::now();
    while !got.contains(&canon.join("extra/deep/later.rs")) && t.elapsed() < Duration::from_secs(5)
    {
        if let Ok(batch) = rx.recv_timeout(Duration::from_millis(500)) {
            got.extend(batch);
        }
    }
    assert!(got.contains(&canon.join("extra/deep/later.rs")), "{got:?}");
}

#[test]
fn watcher_fails_only_for_an_unwatchable_root() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    let out = tmp.path().join("out");
    fixture(&root);
    let (ing, _) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    let (tx, _rx) = crossbeam_channel::unbounded();
    assert!(matches!(ing.watch(tx), Err(IngestError::Watch(_))));
}

/// Rewrites `rel` under `root` every `every` until the returned guard drops.
struct Churn(
    Arc<std::sync::atomic::AtomicBool>,
    Option<std::thread::JoinHandle<()>>,
);

impl Churn {
    fn start(root: &Path, rels: &[&str], every: Duration) -> Self {
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (flag, root) = (stop.clone(), root.to_path_buf());
        let rels: Vec<String> = rels.iter().map(|r| r.to_string()).collect();
        let thread = std::thread::spawn(move || {
            let mut n = 0u64;
            while !flag.load(std::sync::atomic::Ordering::Relaxed) {
                for rel in &rels {
                    write(&root, rel, &format!("pub fn churn() -> u64 {{ {n} }}\n"));
                }
                n += 1;
                std::thread::sleep(every);
            }
        });
        Self(stop, Some(thread))
    }
}

impl Drop for Churn {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(t) = self.1.take() {
            let _ = t.join();
        }
    }
}

/// Receive until a batch contains `want`: when it arrived, and every path
/// received on the way.
fn wait_for(
    rx: &crossbeam_channel::Receiver<Vec<PathBuf>>,
    want: &Path,
    limit: Duration,
) -> (Option<Duration>, Vec<PathBuf>) {
    let t = Instant::now();
    let mut seen = Vec::new();
    while t.elapsed() < limit {
        if let Ok(batch) = rx.recv_timeout(Duration::from_millis(50)) {
            let hit = batch.iter().any(|p| p == want);
            seen.extend(batch);
            if hit {
                return (Some(t.elapsed()), seen);
            }
        }
    }
    (None, seen)
}

#[test]
fn ignored_churn_does_not_hold_back_a_batch() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    fixture(&root);
    let (ing, _) =
        Ingestor::open(config(&root, &tmp.path().join("out")), IdInterner::new(1)).unwrap();
    let (tx, rx) = crossbeam_channel::unbounded();
    let _handle = ing.watch(tx).unwrap();
    let canon = root.canonicalize().unwrap();
    // Gitignored and unsupported files rewritten every 100 ms, well inside the debounce.
    let _noise = Churn::start(
        &root,
        &["gen/noise.rs", "build.log"],
        Duration::from_millis(100),
    );
    std::thread::sleep(Duration::from_millis(400));
    let t = Instant::now();
    write(&root, "src/real.rs", "pub fn real() {}\n");
    let (took, seen) = wait_for(&rx, &canon.join("src/real.rs"), Duration::from_secs(3));
    println!("watch: batch under ignored churn after {took:?}");
    let took = took.expect("ignored churn suppressed the batch");
    assert!(
        took < MAX_BATCH_WAIT,
        "released by the quiet period, not the max wait: {took:?}"
    );
    assert!(t.elapsed() >= DEBOUNCE);
    assert_eq!(
        seen,
        vec![canon.join("src/real.rs")],
        "noise leaked into a batch"
    );
}

/// Batches keep coming while a file is written without end. When exactly each is
/// due is proved with an injected clock in `watch.rs`; here a writer or an event
/// held up for longer than the debounce rightly closes a batch early, so
/// neither end of the wait can be asserted against the wall clock.
#[test]
fn batches_keep_coming_under_continuous_real_writes() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    fixture(&root);
    let (ing, _) =
        Ingestor::open(config(&root, &tmp.path().join("out")), IdInterner::new(1)).unwrap();
    let (tx, rx) = crossbeam_channel::unbounded();
    let _handle = ing.watch(tx).unwrap();
    let canon = root.canonicalize().unwrap();
    let _hot = Churn::start(&root, &["src/hot.rs"], Duration::from_millis(100));
    for n in 1..=3 {
        let (took, _) = wait_for(&rx, &canon.join("src/hot.rs"), Duration::from_secs(30));
        println!("watch: batch {n} under continuous writes after {took:?}");
        took.expect("continuous writes starved the batch");
    }
}

#[test]
fn drop_returns_promptly_while_events_stream() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    fixture(&root);
    let (ing, _) =
        Ingestor::open(config(&root, &tmp.path().join("out")), IdInterner::new(1)).unwrap();
    // Nobody drains this bounded channel, so the thread is also mid-send.
    let (tx, _rx) = crossbeam_channel::bounded(1);
    let handle = ing.watch(tx).unwrap();
    let _churn = Churn::start(
        &root,
        &["src/a.rs", "src/b.rs", "gen/c.rs"],
        Duration::from_millis(5),
    );
    std::thread::sleep(Duration::from_millis(2_500));
    // Dropped on a helper thread so a regression fails here instead of hanging.
    let (done_tx, done_rx) = crossbeam_channel::bounded(1);
    std::thread::spawn(move || {
        let t = Instant::now();
        drop(handle);
        let _ = done_tx.send(t.elapsed());
    });
    let took = done_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("WatchHandle::drop hung while events were streaming");
    println!("watch: drop under streaming events took {took:?}");
    assert!(took < Duration::from_millis(300), "drop took {took:?}");
}

// ---------------------------------------------------------------- timing

/// Generate `files` Rust files of `fns` functions each, chained within a
/// file and calling into the next file.
pub(crate) fn synthetic_repo(root: &Path, files: usize, fns: usize) {
    let mut lib = String::new();
    for i in 0..files {
        lib.push_str(&format!("pub mod m{i};\n"));
        let next = (i + 1) % files;
        let mut src = format!("use crate::m{next};\n\n");
        for j in 0..fns {
            let callee = if j + 1 < fns {
                format!("f{}() + ", j + 1)
            } else {
                String::new()
            };
            src.push_str(&format!(
                "pub fn f{j}() -> u32 {{ {callee}m{next}::f{j}() * 0 + {j} }}\n"
            ));
        }
        write(root, &format!("src/m{i}.rs"), &src);
    }
    write(root, "src/lib.rs", &lib);
}

#[test]
fn single_file_patch_on_a_50k_node_graph_is_fast() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    let out = tmp.path().join("out");
    synthetic_repo(&root, 340, 150);
    let t = Instant::now();
    let (mut ing, report) = Ingestor::open(
        IngestConfig::new("synthetic", &root, &out),
        IdInterner::new(1),
    )
    .unwrap();
    println!("synthetic cold open: {report:?} wall {:?}", t.elapsed());
    assert!(report.nodes >= 50_000, "{} nodes", report.nodes);

    let externals = |i: &Ingestor| {
        i.snapshot()
            .nodes
            .iter()
            .filter(|n| n.kind == NodeKind::External)
            .count()
    };
    let externals_cold = externals(&ing);
    let mut timings = Vec::new();
    for round in 0..3 {
        let rel = format!("src/m{}.rs", 17 + round);
        let mut text = std::fs::read_to_string(root.join(&rel)).unwrap();
        text.push_str(&format!("pub fn added{round}() -> u32 {{ f3() + f4() }}\n"));
        std::fs::write(root.join(&rel), text).unwrap();
        let t = Instant::now();
        let delta = ing
            .apply_changed(&[PathBuf::from(&rel)])
            .unwrap()
            .expect("a delta");
        let took = t.elapsed();
        timings.push(took);
        println!(
            "apply_changed({rel}) on {} nodes / {} edges: {took:?} (+{} nodes, ~{} nodes, +{} edges)",
            ing.snapshot().nodes.len(),
            ing.snapshot().edges.len(),
            delta.added_nodes.len(),
            delta.changed_nodes.len(),
            delta.added_edges.len()
        );
        assert!(
            delta
                .added_nodes
                .iter()
                .any(|n| *n.label == format!("added{round}")),
            "{:?}",
            delta.added_nodes
        );
    }
    let best = timings.iter().min().unwrap();
    let profile = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    println!("single-file apply_changed best of 3 ({profile}): {best:?}");
    // The sub-second bar is for the build the server ships (release). In the
    // dev profile this crate and codescape-model run unoptimised (the
    // workspace's `[profile.dev.package."*"]` optimises dependencies only), so
    // debug gets a looser bound; both numbers are printed.
    let bar = if cfg!(debug_assertions) {
        Duration::from_secs(4)
    } else {
        Duration::from_secs(1)
    };
    assert!(
        *best < bar,
        "single-file patch took {best:?} ({profile}, bar {bar:?})"
    );

    // The preview's edges around the patched files equal the exact rebuild's
    // (stubs a single-file patch may mint for `use crate::mN` aside).
    let around = |i: &Ingestor| {
        let ext: HashSet<u32> = i
            .snapshot()
            .nodes
            .iter()
            .filter(|n| n.kind == NodeKind::External)
            .map(|n| n.id)
            .collect();
        let key = |id: u32| i.interner().key_of(id).unwrap().to_string();
        i.snapshot()
            .edges
            .iter()
            .filter(|e| !ext.contains(&e.source) && !ext.contains(&e.target))
            .map(|e| {
                (
                    key(e.source),
                    key(e.target),
                    e.relation.as_str().to_string(),
                )
            })
            .filter(|(s, t, _)| {
                ["src_m17", "src_m18", "src_m19"]
                    .iter()
                    .any(|p| s.starts_with(p) || t.starts_with(p))
            })
            .collect::<BTreeSet<_>>()
    };
    let preview = around(&ing);

    // The settle (exact re-assembly from the per-file cache) removes those
    // stubs and recomputes analytics.
    let t = Instant::now();
    let (delta, retained) = ing.recompute_analytics().unwrap();
    println!(
        "recompute_analytics with settle: {:?} (removed {}, changed {}, retained {retained:.3})",
        t.elapsed(),
        delta.removed_nodes.len(),
        delta.changed_nodes.len()
    );
    assert_eq!(
        externals(&ing),
        externals_cold,
        "live-patch stubs survive the settle"
    );
    let settled = around(&ing);
    assert_eq!(
        preview.difference(&settled).collect::<Vec<_>>(),
        Vec::<&(String, String, String)>::new(),
        "preview edges the exact build lacks"
    );
    // A single-file extract has no corpus module map, so `use crate::mN`
    // points at a stub until the settle: those import edges are the only misses.
    let missed: Vec<_> = settled.difference(&preview).collect();
    println!(
        "preview: {} edges around the patched files, {} module imports deferred to the settle",
        preview.len(),
        missed.len()
    );
    for (s, t, rel) in &missed {
        assert!(
            rel.starts_with("imports")
                && node(&ing, t).kind == NodeKind::File
                && node(&ing, s).kind == NodeKind::File,
            "preview missed {s} -{rel}-> {t}"
        );
    }
    let t = Instant::now();
    ing.recompute_analytics().unwrap();
    println!("recompute_analytics without settle: {:?}", t.elapsed());
}

// ---------------------------------------------------------------- dogfood

/// Manual smoke test on this repository's own crates:
/// `cargo test -p codescape-ingest dogfood -- --ignored --nocapture`.
#[test]
#[ignore = "reads the whole checkout; run manually"]
fn dogfood_codescape_crates() {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()
        .unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let t = Instant::now();
    let (ing, report) = Ingestor::open(
        IngestConfig::new("codescape-crates", &crates, tmp.path()),
        IdInterner::new(1),
    )
    .unwrap();
    println!("dogfood report: {report:#?}");
    println!(
        "dogfood wall {:?}, tiers {:?}",
        t.elapsed(),
        ing.snapshot().tier_counts()
    );
    ing.snapshot().validate().unwrap();
    let t = Instant::now();
    let (mut again, report2) = Ingestor::open(
        IngestConfig::new("codescape-crates", &crates, tmp.path()),
        IdInterner::new(1),
    )
    .unwrap();
    println!(
        "dogfood reopen: from_cache {} in {:?} ({} ms reported)",
        report2.from_cache,
        t.elapsed(),
        report2.duration_ms
    );
    let mut kinds: BTreeMap<String, usize> = BTreeMap::new();
    for n in &again.snapshot().nodes {
        *kinds.entry(n.kind.as_str().to_string()).or_default() += 1;
    }
    println!("dogfood kinds: {kinds:?}");
    if let Some(&(id, _)) = again.search("GraphSnapshot", 1).first() {
        println!(
            "dogfood explain: {}",
            again.explain(id, 400).unwrap().summary
        );
    }

    // The live path on real files, unmodified so nothing in `crates/` changes:
    // the largest Rust file and the largest TypeScript file, then the settle.
    let largest = |lang: Lang| {
        again
            .snapshot()
            .nodes
            .iter()
            .filter(|n| n.kind == NodeKind::File && n.lang == lang)
            .max_by_key(|n| n.size)
            .and_then(|n| n.path.as_deref().map(str::to_string))
    };
    let picks: Vec<String> = [Lang::Rust, Lang::TypeScript]
        .into_iter()
        .filter_map(largest)
        .collect();
    for rel in &picks {
        let t = Instant::now();
        let delta = again.apply_changed(&[PathBuf::from(rel)]).unwrap();
        println!(
            "dogfood apply_changed({rel}, unmodified): {:?}, delta {}",
            t.elapsed(),
            delta.map_or("none".to_string(), |d| format!(
                "+{} -{} ~{} nodes, +{} -{} edges, added {:?}",
                d.added_nodes.len(),
                d.removed_nodes.len(),
                d.changed_nodes.len(),
                d.added_edges.len(),
                d.removed_edges.len(),
                d.added_nodes
                    .iter()
                    .map(|n| format!("{}:{}", n.kind.as_str(), n.key))
                    .collect::<Vec<_>>()
            ))
        );
    }
    let t = Instant::now();
    let (delta, retained) = again.recompute_analytics().unwrap();
    println!(
        "dogfood recompute_analytics with settle: {:?} (removed {}, added {}, changed {}, retained {retained:.3})",
        t.elapsed(),
        delta.removed_nodes.len(),
        delta.added_nodes.len(),
        delta.changed_nodes.len()
    );
    let t = Instant::now();
    again.recompute_analytics().unwrap();
    println!(
        "dogfood recompute_analytics without settle: {:?}",
        t.elapsed()
    );
}

/// The slow half of the analytics only reads, so questions are answered while it
/// runs; what it found is not used if the graph moved on meanwhile.
#[test]
fn prepared_analytics_are_adopted_only_by_the_graph_they_were_made_from() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("repo");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(
        root.join("src/a.rs"),
        "fn alpha() { beta() }\nfn beta() {}\n",
    )
    .unwrap();
    let out = dir.path().join("out");
    let (mut ing, _) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    let edit = |ing: &mut Ingestor, text: &str| {
        std::fs::write(root.join("src/a.rs"), text).unwrap();
        ing.apply_changed(&[root.join("src/a.rs")])
            .unwrap()
            .unwrap();
    };

    edit(&mut ing, "fn alpha() { gamma() }\nfn gamma() {}\n");
    let early = ing.prepare_analytics().unwrap();
    assert!(!ing.search("gamma", 5).is_empty());
    edit(&mut ing, "fn alpha() { delta() }\nfn delta() {}\n");
    let before = ing.snapshot().clone();
    assert!(ing.adopt(early).is_none(), "an older graph's answer");
    assert_eq!(*ing.snapshot(), before);

    let next = ing.prepare_analytics().unwrap();
    let (delta, _) = ing.adopt(next).expect("nothing changed since");
    assert_eq!(delta.from_revision, before.revision);
    assert_eq!(ing.snapshot().revision, before.revision + 1);
    ing.snapshot().validate().unwrap();
    assert!(!ing.search("delta", 5).is_empty());
}

/// A change that leaves the drawn graph as it was takes no revision, yet it is a
/// change: older analytics must not undo it.
#[test]
fn analytics_from_before_an_edit_nobody_can_see_are_not_adopted() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("estate");
    for repo in ["app", "other"] {
        std::fs::create_dir_all(root.join(repo).join(".git")).unwrap();
        write(
            &root,
            &format!("{repo}/Cargo.toml"),
            &format!("[package]\nname='{repo}'\n[dependencies]\n# none\n"),
        );
        write(
            &root,
            &format!("{repo}/src/lib.rs"),
            &format!("pub fn {repo}_one() {{}}\n"),
        );
    }
    let cfg = config(&root, &dir.path().join("out"));
    let (mut ing, _) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    write(&root, "app/src/lib.rs", "pub fn app_two() {}\n");
    ing.apply_changed(&["app/src/lib.rs".into()])
        .unwrap()
        .unwrap();
    let early = ing.prepare_analytics().unwrap();
    write(
        &root,
        "app/Cargo.toml",
        "[package]\nname='app'\n[dependencies]\nother='1'\n",
    );
    assert!(ing
        .apply_changed(&["app/Cargo.toml".into()])
        .unwrap()
        .is_none());
    assert_eq!(ing.estate().links.len(), 1);
    assert!(ing.adopt(early).is_none(), "an older graph's answer");
    assert_eq!(ing.estate().links.len(), 1, "the edit is kept");
    assert!(ing.links_stale(), "and still due");
}

// ------------------------------------------------------- configuration files

/// A repository whose configuration files all have `zzq` in their names, and
/// whose code refers to them in the ways graphicle follows.
fn configured_repo(root: &Path) {
    for name in [
        "netrc-zzq.conf",
        "wg-zzq.conf",
        "env.zzq.toml",
        "services/zzq-acme.service",
        "services/zzq-acme.timer",
        "customers-zzq/app.toml",
        "infra/zzq.tfvars",
        "infra/zzq.tf",
        "infra/zzq.hcl",
        "web/zzq.json",
        "web/zzq.jsonc",
        "tsconfig.zzq.json",
        "Dockerfile.zzq",
        "zzq.dockerfile",
        "zzq.gdextension",
        "zzq.godot",
        "conf/zzq.yaml",
        "conf/zzq.conf.j2",
        "zzq.ini",
        "zzq-hosts",
        "netrc.zzqcorp",
    ] {
        // Keys a JSON reader turns into symbols.
        write(
            root,
            name,
            "{\"extends\": \"zzqbase\", \"dependencies\": {\"zzqdep\": \"1\"}}\n",
        );
    }
    write(
        root,
        "web/app.ts",
        "import data from './zzq.json';\nimport './zzq.jsonc';\nimport more from '../tsconfig.zzq';\nexport function boot() { return [data, more]; }\n",
    );
    write(root, "web/lib.js", "const c = require('./zzq.json');\n");
    write(
        root,
        "run.sh",
        "#!/bin/bash\nsource ./netrc-zzq.conf\n./wg-zzq.conf\nbash services/zzq-acme.service\n",
    );
    write(
        root,
        "tsconfig.json",
        "{\"extends\": \"./tsconfig.zzq.json\"}\n",
    );
    write(
        root,
        "package.json",
        "{\"name\": \"app\", \"dependencies\": {\"shared\": \"1\"}}\n",
    );
    write(root, "shared/package.json", "{\"name\": \"shared\"}\n");
    write(root, "Cargo.toml", "[workspace]\n");
    write(root, "project.godot", "[application]\n");
    write(root, "CMakeLists.txt", "project(x)\n");
    write(root, "Dockerfile", "FROM scratch\n");
    write(root, "pyproject.toml", "[project]\nname = 'x'\n");
    write(root, "s/glow.gdshader", "shader_type spatial;\n");
    write(root, "s/site.css", "a {}\n");
    write(root, "s/main.tscn", "[gd_scene]\n");
    write(root, "README.md", "[the settings](netrc-zzq.conf)\n");
}

/// Everything a client can be told about a graph, as text.
fn everything_said(ing: &Ingestor, coverage: &Coverage) -> String {
    let hits: Vec<u32> = ing.search("zzq", 200).into_iter().map(|h| h.0).collect();
    let about: Vec<String> = ing
        .snapshot()
        .nodes
        .iter()
        .map(|n| ing.explain(n.id, 0).unwrap().summary)
        .collect();
    assert!(hits.len() <= ing.snapshot().nodes.len());
    format!(
        "{}{}{}{about:?}",
        serde_json::to_string(ing.snapshot()).unwrap(),
        serde_json::to_string(&ing.estate()).unwrap(),
        serde_json::to_string(coverage).unwrap(),
    )
}

/// Where `zzq` shows up, for a readable failure.
fn leaks(said: &str) -> BTreeSet<String> {
    let low = said.to_lowercase();
    low.match_indices("zzq")
        .map(|(i, _)| low[i.saturating_sub(40)..(i + 20).min(low.len())].to_string())
        .collect()
}

#[test]
fn configuration_files_are_counted_but_not_named() {
    for include_docs in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let (root, out) = (tmp.path().join("repo"), tmp.path().join("out"));
        configured_repo(&root);
        let mut cfg = config(&root, &out);
        cfg.include_docs = include_docs;
        let (mut ing, report) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
        assert_eq!(
            leaks(&everything_said(&ing, &report.coverage)),
            BTreeSet::new()
        );
        // Live edits say no more.
        write(&root, "services/zzq-new.service", "x\n");
        write(
            &root,
            "web/app.ts",
            "import d from './zzq.json';\nexport function boot() {}\n",
        );
        let delta = ing
            .apply_changed(&[
                root.join("services/zzq-new.service"),
                root.join("web/zzq.json"),
                root.join("web/app.ts"),
            ])
            .unwrap();
        ing.recompute_analytics().unwrap();
        let said = format!(
            "{}{}",
            serde_json::to_string(&delta).unwrap(),
            everything_said(&ing, &report.coverage)
        );
        assert_eq!(leaks(&said), BTreeSet::new());
        for listed in [
            "package.json",
            "shared/package.json",
            "Cargo.toml",
            "tsconfig.json",
            "project.godot",
            "CMakeLists.txt",
            "Dockerfile",
            "pyproject.toml",
            "s/glow.gdshader",
            "s/site.css",
            "s/main.tscn",
            "run.sh",
        ] {
            // graphicle collects CMakeLists.txt only as a document.
            if listed != "CMakeLists.txt" {
                assert!(ing.file_id(listed).is_some(), "{listed}");
            }
        }
    }
}

/// Turning the setting on lists them, turning it off stops at once, and no file
/// ever gets another id for it, so saved positions and timelines stay good.
#[test]
fn the_setting_lists_configuration_and_ids_survive_it() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, out) = (tmp.path().join("repo"), tmp.path().join("out"));
    configured_repo(&root);
    // Not listed either way: it looks like it holds keys.
    write(&root, "secrets/app.toml", "x = 1\n");
    write(&root, "listed/app.toml", "x = 1\n");
    write(&root, "api-token.json", "{}\n");
    let mut shown = config(&root, &out);
    shown.show_config_files = true;
    let hidden = config(&root, &out);
    let files = |ing: &Ingestor| -> BTreeMap<String, u32> {
        ing.snapshot()
            .nodes
            .iter()
            .filter(|n| n.kind == NodeKind::File)
            .map(|n| (n.path.as_deref().unwrap().to_string(), n.id))
            .collect()
    };

    // As an earlier version left the directory: everything listed.
    let (first, report) = Ingestor::open(shown.clone(), IdInterner::new(1)).unwrap();
    assert_eq!(report.coverage.configuration, 0);
    let all = files(&first);
    for name in [
        "netrc-zzq.conf",
        "services/zzq-acme.service",
        "tsconfig.zzq.json",
        "web/zzq.json",
        "Dockerfile.zzq",
        "listed/app.toml",
    ] {
        assert!(all.contains_key(name), "{name}");
    }
    for name in ["infra/zzq.tfvars", "secrets/app.toml", "api-token.json"] {
        assert!(!all.contains_key(name), "{name}");
    }

    let (second, report) = Ingestor::open(hidden, first.interner().clone()).unwrap();
    assert!(!report.from_cache, "the cached graph holds the names");
    assert_eq!(report.coverage.configuration, 22);
    assert_eq!(
        leaks(&everything_said(&second, &report.coverage)),
        BTreeSet::new()
    );
    for (path, id) in files(&second) {
        assert_eq!(all[&path], id, "{path}");
    }
    assert!(!std::fs::read_to_string(out.join(".graphicle/graph.json"))
        .unwrap()
        .contains("netrc-zzq"));

    let (third, _) = Ingestor::open(shown, second.interner().clone()).unwrap();
    assert_eq!(files(&third), all);
    let links = edge_keys(&first);
    assert_eq!(edge_keys(&third), links, "every link is back");
    let kept = edge_keys(&second);
    assert!(!kept.is_empty() && kept.is_subset(&links));
}

/// Keys of the packages and files outside the graph, and the files that import each.
fn outside(ing: &Ingestor) -> BTreeMap<String, BTreeSet<String>> {
    let s = ing.snapshot();
    let idx = s.index();
    s.nodes
        .iter()
        .filter(|n| n.path.is_none() || n.key.starts_with("ref_"))
        .map(|n| {
            let by = s
                .edges
                .iter()
                .filter(|e| e.target == n.id)
                .filter_map(|e| Some(s.nodes[idx[&e.source]].path.as_deref()?.to_string()))
                .collect();
            (n.key.to_string(), by)
        })
        .collect()
}

/// The names of withheld files follow the tree: one that is created, renamed or
/// removed while running, alone or with its directory.
#[test]
fn a_configuration_file_that_appears_while_running_takes_its_references_along() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, out) = (tmp.path().join("repo"), tmp.path().join("out"));
    write(
        &root,
        "web/app.ts",
        "import a from './zzq';\nimport b from '../deep/er/zzr';\nexport function boot() { return [a, b]; }\n",
    );
    write(&root, "web/other.ts", "export function other() {}\n");
    let (mut ing, _) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    let said = |ing: &Ingestor| serde_json::to_string(ing.snapshot()).unwrap();
    assert!(said(&ing).contains("zzq") && said(&ing).contains("zzr"));

    let (tx, rx) = crossbeam_channel::unbounded();
    let watch = ing.watch(tx).unwrap();
    let follow = |ing: &mut Ingestor, gone: &str| {
        let end = Instant::now() + Duration::from_secs(20);
        while said(ing).contains(gone) && Instant::now() < end {
            if let Ok(batch) = rx.recv_timeout(Duration::from_millis(200)) {
                if let Some(delta) = ing.apply_changed(&batch).unwrap() {
                    let named = delta.changed_paths.iter().any(|p| p.contains("zz"));
                    assert!(!named, "{:?}", delta.changed_paths);
                }
            }
        }
        assert!(!said(ing).contains(gone), "{gone} is still named");
    };
    // Under another name first, as an editor or a deployment writes it.
    write(&root, "web/part.tmp", "{}\n");
    std::fs::rename(root.join("web/part.tmp"), root.join("web/zzq.json")).unwrap();
    follow(&mut ing, "zzq");
    write(&tmp.path().join("aside"), "er/zzr.json", "{}\n");
    std::fs::rename(tmp.path().join("aside"), root.join("deep")).unwrap();
    follow(&mut ing, "zzr");
    drop(watch);

    // Told by path instead (the agent hook), and gone again: a name that no
    // file has is only a name.
    std::fs::remove_file(root.join("web/zzq.json")).unwrap();
    std::fs::remove_dir_all(root.join("deep")).unwrap();
    ing.apply_changed(&[root.join("web/zzq.json"), root.join("deep")])
        .unwrap();
    write(&root, "web/app.ts", "import a from './zzq';\nimport b from '../deep/er/zzr';\nexport function boot() { return [a, b, 1]; }\n");
    ing.apply_changed(&["web/app.ts".into()]).unwrap();
    assert!(said(&ing).contains("zzq") && said(&ing).contains("zzr"));
    write(&root, "web/zzq.json", "{}\n");
    ing.apply_changed(&["web/zzq.json".into()])
        .unwrap()
        .expect("the reference goes");
    assert!(!said(&ing).contains("zzq"));
}

/// An edit does not read the tree again to know the names.
#[test]
fn an_edit_does_not_walk_the_tree_for_withheld_names() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, out) = (tmp.path().join("repo"), tmp.path().join("out"));
    write(&root, "a.ts", "export function a() {}\n");
    write(&root, "conf/zzq.json", "{}\n");
    let (mut ing, _) = Ingestor::open(config(&root, &out), IdInterner::new(1)).unwrap();
    let before = ing.filter.walks();
    write(
        &root,
        "a.ts",
        "export function a() {}\nexport function b() {}\n",
    );
    ing.apply_changed(&["a.ts".into()]).unwrap().unwrap();
    assert_eq!(ing.filter.walks(), before);
}

/// What code or a manifest calls by a package's name says nothing about a
/// withheld file that happens to have the same one.
#[test]
fn a_package_called_like_a_withheld_file_stays() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("estate");
    for repo in ["app", "loom", "other"] {
        std::fs::create_dir_all(root.join(repo).join(".git")).unwrap();
    }
    write(
        &root,
        "app/package.json",
        "{\"name\": \"app\", \"dependencies\": {\"loom\": \"1\", \"redis\": \"5\", \"@types/loom\": \"1\"}}\n",
    );
    write(
        &root,
        "app/web/app.ts",
        "import { weave } from 'loom';\nimport {\n  createClient,\n} from 'redis';\nimport type { T } from '@types/loom';\nimport left from 'left-pad';\nexport function boot() { return weave(createClient(left)); }\n",
    );
    write(&root, "app/web/bad.ts", "import acme from './acme.json';\nimport other from './acme';\nimport redis from './redis.json';\nexport const x = [acme, other, redis];\n");
    write(
        &root,
        "app/tool.py",
        "import redis\nfrom serde import x\ndef go():\n    redis.go()\n",
    );
    write(
        &root,
        "app/run.sh",
        "#!/bin/bash\nsource ./redis.conf\nsource conf/acme.conf\n",
    );
    write(
        &root,
        "app/tsconfig.json",
        "{\"extends\": \"./tsconfig.acme.json\"}\n",
    );
    write(
        &root,
        "app/Cargo.toml",
        "[package]\nname='app'\n[dependencies]\nloom='1'\nserde='1'\n",
    );
    write(
        &root,
        "app/src/main.rs",
        "use loom::weave;\nuse redis::{\n    Client,\n};\nfn main(c: Client) { weave(); }\n",
    );
    write(
        &root,
        "loom/package.json",
        "{\"name\": \"loom\", \"main\": \"index.js\"}\n",
    );
    write(&root, "loom/index.js", "export function weave() {}\n");
    write(&root, "loom/Cargo.toml", "[package]\nname='loom'\n");
    write(&root, "loom/src/lib.rs", "pub fn weave() {}\n");
    write(&root, "other/lib.js", "export const o = 1;\n");
    let cfg = config(&root, &tmp.path().join("out"));
    let (plain, _) = Ingestor::open(cfg.clone(), IdInterner::new(1)).unwrap();

    for hidden in [
        // The same repository, another one, and the project's own.
        "app/redis.yaml",
        "app/left-pad.toml",
        "app/client.yaml",
        "other/serde.json",
        "loom/loom.toml",
        "other/types/loom.json",
        "app/web/acme.json",
        "app/web/redis.json",
        "app/conf/acme.conf",
        "app/redis.conf",
        "app/tsconfig.acme.json",
    ] {
        write(&root, hidden, "{}\n");
    }
    let bare = [
        "ref_loom",
        "ref_redis",
        "ref_types_loom",
        "ref_left_pad",
        "redis",
        "serde",
        "client",
    ];
    let check = |ing: &Ingestor, when: &str| {
        let out = outside(ing);
        for name in bare {
            assert!(
                out.contains_key(name),
                "{when}: {name} is gone from {out:?}"
            );
        }
        assert!(out.keys().all(|k| !k.contains("acme")), "{when}: {out:?}");
        for by in out.values() {
            assert!(!by.contains("app/web/bad.ts"), "{when}: {out:?}");
            assert!(!by.contains("app/run.sh"), "{when}: {out:?}");
            assert!(!by.contains("app/tsconfig.json"), "{when}: {out:?}");
        }
        let estate = ing.estate();
        assert_eq!(estate.links, plain.estate().links, "{when}");
        assert!(!estate.links.is_empty());
        let across = |ing: &Ingestor| -> BTreeSet<(String, String)> {
            crossings(ing)
                .into_iter()
                .filter(|(a, _)| a.starts_with("app/"))
                .collect()
        };
        assert_eq!(across(ing), across(&plain), "{when}");
        assert!(!across(ing).is_empty(), "{when}");
    };
    let (mut ing, _) = Ingestor::open(cfg.clone(), IdInterner::new(1)).unwrap();
    check(&ing, "cold");
    for file in ["app/web/app.ts", "app/web/bad.ts", "app/tool.py"] {
        let mut text = std::fs::read_to_string(root.join(file)).unwrap();
        text.push('\n');
        write(&root, file, &text);
    }
    ing.apply_changed(&[
        "app/web/app.ts".into(),
        "app/web/bad.ts".into(),
        "app/tool.py".into(),
    ])
    .unwrap();
    check(&ing, "after an edit");
    ing.recompute_analytics().unwrap();
    check(&ing, "after a rebuild");
    let (again, report) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    assert!(report.from_cache);
    check(&again, "from the cache");
}

/// The ways of naming a withheld file that do not look like its name on disk.
#[test]
fn a_reference_to_a_withheld_file_is_known_however_it_is_written() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    write(&root, ".gitignore", "local/\n");
    write(
        &root,
        "web/app.ts",
        "import {\n  zzqa,\n  other,\n} from './zzqmulti.json';\n\
         import b from './zzqraw.json?raw';\n\
         import c from 'raw-loader!./zzqbang.json';\n\
         import d from './zzqabsent.json';\n\
         import e from '../local/zzqignored.json';\n\
         import e2 from '../local/zzqignoredtoo';\n\
         import f from './zzqlink.json';\n\
         import f2 from './zzqlink';\n\
         import g from '../.config/zzqdir.json';\n\
         import h from './.zzqrc';\n\
         import i from './ZZQCAPS.JSON';\n\
         import j from './zzqcaf\u{e9}.json';\n\
         import j2 from './zzqcaf\u{e9}';\n\
         import k from './zzqdot.toml.';\n\
         import l from '@/zzqalias';\n\
         import m from '~/web/zzqalias';\n\
         import n from 'web/zzqalias';\n\
         import type { T } from './zzqtyped.json';\n\
         export { q1 } from './zzqnamed.json';\n\
         export function boot() { return import('./zzqlazy.json'); }\n",
    );
    write(
        &root,
        "web/pass.ts",
        "import x from './zzqpassed';\nexport const y = x;\nimport pad from 'left-pad';\nexport const z = pad;\n",
    );
    write(
        &root,
        "web/lib.js",
        "const a = require('./zzqreq'), b = require('left-pad');\n",
    );
    write(
        &root,
        "run.sh",
        "#!/bin/bash\nsource \"$DIR/zzqvar.conf\"\nsource ./.env.zzq\nsource ./zzqabsent.conf\n",
    );
    write(
        &root,
        "py/a.py",
        "from . import b\nfrom .zzqpy import (x,\n  y)\n",
    );
    write(&root, "c/a.c", "#include \"zzqc.conf\"\nint main() {}\n");
    write(
        &root,
        "tsconfig.json",
        "{\"extends\": [\"./zzqts.json\", \"base\"]}\n",
    );
    write(
        &root,
        "package.json",
        "{\"name\": \"app\", \"exports\": {\"./web/zzqreq\": \"./web/zzqreq.json\"}}\n",
    );
    for name in [
        "web/zzqmulti.json",
        "web/zzqraw.json",
        "web/zzqbang.json",
        "local/zzqignored.json",
        "local/zzqignoredtoo.json",
        "aside/zzqlink.json",
        ".config/zzqdir.json",
        "web/.zzqrc",
        "web/ZZQCAPS.JSON",
        // As macOS writes it: the accent on its own.
        "web/zzqcafe\u{301}.json",
        "web/zzqdot.toml.",
        "web/zzqalias.json",
        "web/zzqtyped.json",
        "web/zzqnamed.json",
        "web/zzqlazy.json",
        "web/zzqreq.json",
        "web/zzqpassed.json",
        "zzqvar.conf",
        ".env.zzq",
        "py/zzqpy.json",
        "c/zzqc.conf",
        "zzqts.json",
    ] {
        write(&root, name, "{}\n");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink("../aside/zzqlink.json", root.join("web/zzqlink.json")).unwrap();
    let cfg = config(&root, &tmp.path().join("out"));
    let (mut ing, report) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    assert_eq!(
        leaks(&everything_said(&ing, &report.coverage)),
        BTreeSet::new()
    );
    let files = [
        "web/pass.ts",
        "web/app.ts",
        "web/lib.js",
        "run.sh",
        "py/a.py",
        "c/a.c",
        "package.json",
        "tsconfig.json",
    ];
    for f in files {
        let text = std::fs::read_to_string(root.join(f)).unwrap();
        write(&root, f, &format!("{text}\n"));
    }
    let delta = ing.apply_changed(&files.map(PathBuf::from)).unwrap();
    assert_eq!(
        leaks(&serde_json::to_string(&delta).unwrap()),
        BTreeSet::new()
    );
    assert_eq!(
        leaks(&everything_said(&ing, &report.coverage)),
        BTreeSet::new()
    );
    assert!(outside(&ing).contains_key("ref_left_pad"));
}

/// Comments, headings and the keys of a listed manifest become nodes with their
/// text as the label.
#[test]
fn a_label_that_mentions_a_withheld_file_is_not_shown() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    write(&root, "wg-zzq.conf", "x\n");
    write(&root, "a b zzq.toml", "x\n");
    write(
        &root,
        "py/a.py",
        "\"\"\"Loads (wg-zzq.conf), then goes.\"\"\"\n# NOTE: uses WG-zzq.conf: for hosts\n# NOTE: see \"a b zzq.toml\"\n# NOTE: kept\ndef f():\n    \"\"\"Reads conf/wg-zzq.conf.\"\"\"\n",
    );
    write(
        &root,
        "web/a.ts",
        "// NOTE: reads wg-zzq.conf first\nexport function a() {}\n",
    );
    write(
        &root,
        "README.md",
        "# Edit wg-zzq.conf now\n\n## Kept heading\n",
    );
    write(
        &root,
        "package.json",
        "{\"name\": \"x\", \"wg-zzq.conf\": {\"y\": 1}}\n",
    );
    let mut cfg = config(&root, &tmp.path().join("out"));
    cfg.include_docs = true;
    let (ing, report) = Ingestor::open(cfg, IdInterner::new(1)).unwrap();
    let said = everything_said(&ing, &report.coverage);
    assert_eq!(leaks(&said), BTreeSet::new());
    assert!(said.contains("NOTE: kept") && said.contains("Kept heading"));
}
