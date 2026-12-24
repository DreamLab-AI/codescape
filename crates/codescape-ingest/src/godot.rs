//! Nodes and links for the files graphicle cannot parse ([`crate::plain`]).
//!
//! Every such file gets a file node. GDScript is parsed with
//! `tree-sitter-gdscript` for its functions, inner classes, signals, constants,
//! enums and calls; scenes, resources and `project.godot` are read for the
//! `res://` paths they name. Links are only made to something found: a
//! `res://` path that is mapped, a `class_name` declared in the same Godot
//! project, a function of the same script. Nothing is matched by likeness.
//!
//! The records have graphicle's own shape, so communities, search and the
//! impact walk treat them like any other file.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

use rayon::prelude::*;
use serde_json::{json, Map, Value};
use tree_sitter::{Node, ParseOptions, ParseState, Parser};

use crate::engine::{attr_str, Graph};

/// Marks a record made here. graphicle's name resolver is never shown these: it
/// would match a Rust call to a GDScript function of the same name.
pub(crate) const MARK: &str = "_codescape";
/// The `class_name` a script declares, kept on its file node.
const CLASS_ATTR: &str = "_gd_class";
/// Largest file read for links; a bigger one is still shown as a file.
const MAX_BYTES: u64 = 4 * 1024 * 1024;

/// Longest a script is parsed for. A sound one of [`MAX_BYTES`] takes a few seconds.
const PARSE_TIME: Duration = Duration::from_secs(10);

type Attributes = Map<String, Value>;

/// Node and edge records ready to add to a graph.
#[derive(Debug, Default)]
pub(crate) struct Records {
    pub(crate) nodes: Vec<(Value, Attributes)>,
    pub(crate) edges: Vec<(Value, Value, Attributes)>,
}

fn file_key(rel: &str) -> String {
    format!("file:{rel}")
}

struct Symbol {
    key: String,
    label: String,
    kind: &'static str,
    lines: (usize, usize),
    parent: String,
}

/// Who a call names: a function of this script, or one of another class.
struct Call {
    from: String,
    class: Option<String>,
    name: String,
}

#[derive(Default)]
struct Parsed {
    rel: String,
    class: Option<String>,
    symbols: Vec<Symbol>,
    calls: Vec<Call>,
    /// Names that may be a `class_name`, and whether the script extends it.
    classes: BTreeSet<(String, bool)>,
    /// `res://` paths, with whether the script extends that one.
    paths: BTreeSet<(String, bool)>,
}

/// Records for `rels` (paths under `root`), linked to each other and to what `graph` holds.
pub(crate) fn records(root: &Path, rels: &[String], graph: &Graph) -> Records {
    let parsed: Vec<Parsed> = rels.par_iter().map(|r| parse(root, r)).collect();
    let mut projects = Projects::default();

    // Everything a link may point at.
    let mut keys: HashSet<String> = HashSet::new();
    let mut classes: HashMap<(String, String), String> = HashMap::new();
    for n in graph.nodes() {
        let a = &n.attributes;
        if !a.contains_key(MARK)
            || rels
                .binary_search_by(|r| r.as_str().cmp(attr_str(a, "source_file")))
                .is_ok()
        {
            continue;
        }
        if let Some(id) = n.id.as_str() {
            keys.insert(id.to_string());
            let (class, rel) = (attr_str(a, CLASS_ATTR), attr_str(a, "source_file"));
            if !class.is_empty() {
                if let Some(p) = projects.of(root, rel) {
                    classes.insert((p, class.to_string()), rel.to_string());
                }
            }
        }
    }
    for p in &parsed {
        keys.insert(file_key(&p.rel));
        keys.extend(p.symbols.iter().map(|s| s.key.clone()));
        if let (Some(class), Some(project)) = (&p.class, projects.of(root, &p.rel)) {
            classes.insert((project, class.clone()), p.rel.clone());
        }
    }

    let mut out = Records::default();
    for p in &parsed {
        let me = file_key(&p.rel);
        let mut a = attributes(
            &p.rel,
            p.rel.rsplit('/').next().unwrap_or(&p.rel),
            "file",
            (1, 1),
        );
        if let Some(c) = &p.class {
            a.insert(CLASS_ATTR.into(), json!(c));
        }
        out.nodes.push((json!(me), a));
        for s in &p.symbols {
            out.nodes
                .push((json!(s.key), attributes(&p.rel, &s.label, s.kind, s.lines)));
            let relation = if s.parent == me { "contains" } else { "method" };
            out.edges.push(edge(&p.rel, &s.parent, &s.key, relation));
        }
        let project = projects.of(root, &p.rel);
        let class_file = |name: &str| {
            let k = (project.clone()?, name.to_string());
            classes.get(&k)
        };
        let mut linked = BTreeSet::new();
        let mut link = |to: String, extends: bool| {
            if to != me && keys.contains(&to) && linked.insert((to.clone(), extends)) {
                let relation = if extends { "inherits" } else { "imports_from" };
                out.edges.push(edge(&p.rel, &me, &to, relation));
            }
        };
        if let Some(project) = &project {
            for (path, extends) in &p.paths {
                let full = if project.is_empty() {
                    path.clone()
                } else {
                    format!("{project}/{path}")
                };
                link(file_key(&full), *extends);
            }
        }
        for (class, extends) in &p.classes {
            if let Some(f) = class_file(class) {
                link(file_key(f), *extends);
            }
        }
        let mut called = BTreeSet::new();
        for c in &p.calls {
            let to = match &c.class {
                None => format!("{me}#{}", c.name),
                Some(class) => match class_file(class) {
                    Some(f) => format!("{}#{}", file_key(f), c.name),
                    None => continue,
                },
            };
            if to != c.from && keys.contains(&to) && called.insert((c.from.clone(), to.clone())) {
                out.edges.push(edge(&p.rel, &c.from, &to, "calls"));
            }
        }
    }
    out
}

fn attributes(rel: &str, label: &str, kind: &str, lines: (usize, usize)) -> Attributes {
    let v = json!({
        "label": label,
        "file_type": "code",
        "type": kind,
        "source_file": rel,
        "source_location": format!("L{}-L{}", lines.0, lines.1),
        "_origin": "ast",
        MARK: true,
    });
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

fn edge(rel: &str, from: &str, to: &str, relation: &str) -> (Value, Value, Attributes) {
    let mut a = Map::new();
    a.insert("relation".into(), json!(relation));
    a.insert("confidence".into(), json!("EXTRACTED"));
    a.insert("source_file".into(), json!(rel));
    a.insert("source_location".into(), json!("L1"));
    a.insert(MARK.into(), json!(true));
    (json!(from), json!(to), a)
}

/// Godot project directory (relative to the root) of each folder: the nearest
/// one above it with a `project.godot`, which is what `res://` starts from.
#[derive(Default)]
struct Projects(HashMap<String, Option<String>>);

impl Projects {
    fn of(&mut self, root: &Path, rel: &str) -> Option<String> {
        let dir = rel.rsplit_once('/').map_or("", |(d, _)| d);
        if let Some(p) = self.0.get(dir) {
            return p.clone();
        }
        let found = Path::new(dir)
            .ancestors()
            .find(|d| root.join(d).join("project.godot").is_file())
            .map(|d| d.to_string_lossy().into_owned());
        self.0.insert(dir.to_string(), found.clone());
        found
    }
}

fn parse(root: &Path, rel: &str) -> Parsed {
    let mut p = Parsed {
        rel: rel.to_string(),
        ..Default::default()
    };
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    if !matches!(
        ext.as_str(),
        "gd" | "tscn" | "tres" | "godot" | "gdshader" | "gdshaderinc"
    ) {
        return p;
    }
    let path = root.join(rel);
    if std::fs::metadata(&path).map_or(true, |m| m.len() > MAX_BYTES) {
        return p;
    }
    let Ok(text) = std::fs::read_to_string(&path) else {
        return p;
    };
    if ext == "gd" {
        script(&text, &mut p, PARSE_TIME);
    } else {
        p.paths = resource_paths(&text).map(|s| (s, false)).collect();
    }
    p
}

/// Every quoted `res://…` path in `text`, without the scheme.
fn resource_paths(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split("res://").skip(1).filter_map(|rest| {
        let end = rest.find(['"', '\'', '\n'])?;
        (end > 0).then(|| rest[..end].to_string())
    })
}

fn script(text: &str, p: &mut Parsed, limit: Duration) {
    let mut parser = Parser::new();
    if parser
        .set_language(&tree_sitter_gdscript::LANGUAGE.into())
        .is_err()
    {
        return;
    }
    let started = Instant::now();
    let mut late = |_: &ParseState| started.elapsed() > limit;
    let options = ParseOptions::new().progress_callback(&mut late);
    let mut read = |at: usize, _| text.as_bytes().get(at..).unwrap_or(&[]);
    let Some(tree) = parser.parse_with_options(&mut read, None, Some(options)) else {
        tracing::warn!(file = %p.rel, "took too long to parse, shown without its symbols");
        return;
    };
    let me = file_key(&p.rel);
    let mut seen = HashSet::new();
    walk(tree.root_node(), text, &me, &me, p, &mut seen, 0);
}

fn text_of<'a>(n: Node, src: &'a str) -> &'a str {
    src.get(n.byte_range()).unwrap_or("")
}

/// Record what `n` declares and uses. `owner` is the enclosing class (or the
/// file), `from` the enclosing function, class or file.
fn walk(
    n: Node,
    src: &str,
    owner: &str,
    from: &str,
    p: &mut Parsed,
    seen: &mut HashSet<String>,
    depth: usize,
) {
    if depth > 400 {
        return; // deeper than any script anyone wrote
    }
    let name = |field: &str| n.child_by_field_name(field).map(|c| text_of(c, src));
    let lines = (n.start_position().row + 1, n.end_position().row + 1);
    let file = file_key(&p.rel);
    let mut inner_owner = owner.to_string();
    let mut inner_from = from.to_string();
    let mut declare = |p: &mut Parsed, name: &str, label: String, kind| {
        let key = if owner == file {
            format!("{file}#{name}")
        } else {
            format!("{owner}.{name}")
        };
        if seen.insert(key.clone()) {
            p.symbols.push(Symbol {
                key: key.clone(),
                label,
                kind,
                lines,
                parent: owner.to_string(),
            });
        }
        key
    };
    match n.kind() {
        "class_name_statement" => p.class = name("name").map(str::to_string),
        "function_definition" => {
            if let Some(f) = name("name") {
                let kind = if owner == file { "function" } else { "method" };
                inner_from = declare(p, f, format!("{f}()"), kind);
            }
        }
        "constructor_definition" => inner_from = declare(p, "_init", "_init()".into(), "method"),
        "class_definition" => {
            if let Some(c) = name("name") {
                inner_owner = declare(p, c, c.to_string(), "class");
                inner_from.clone_from(&inner_owner);
            }
        }
        // Declared at class level only: a local constant is not part of the outline.
        "signal_statement" | "const_statement" | "enum_definition" if from == owner => {
            if let Some(s) = name("name") {
                let kind = match n.kind() {
                    "signal_statement" => "signal",
                    "const_statement" => "constant",
                    _ => "enum",
                };
                declare(p, s, s.to_string(), kind);
            }
        }
        "extends_statement" => {
            for c in children(n) {
                let t = text_of(c, src);
                match c.kind() {
                    "string" => p.paths.extend(resource_paths(t).map(|r| (r, true))),
                    _ => {
                        p.classes.insert((t.to_string(), owner == file));
                    }
                }
            }
            return;
        }
        "string" => {
            // Only a string that is a path: `"res://a.gd"`, not a message about one.
            let t = text_of(n, src).trim_matches(['"', '\'']);
            if let Some(r) = t.strip_prefix("res://").filter(|r| !r.is_empty()) {
                p.paths.insert((r.to_string(), false));
            }
        }
        "call" => {
            if let Some(f) = n.named_child(0).filter(|c| c.kind() == "identifier") {
                p.calls.push(Call {
                    from: from.to_string(),
                    class: None,
                    name: text_of(f, src).to_string(),
                });
            }
        }
        "attribute" => {
            let on = n.named_child(0).filter(|c| c.kind() == "identifier");
            let call = n.named_child(1).filter(|c| c.kind() == "attribute_call");
            if let (Some(on), Some(f)) = (on, call.and_then(|c| c.named_child(0))) {
                let on = text_of(on, src);
                p.calls.push(Call {
                    from: from.to_string(),
                    class: (on != "self").then(|| on.to_string()),
                    name: text_of(f, src).to_string(),
                });
            }
        }
        "identifier" => {
            let t = text_of(n, src);
            if t.starts_with(|c: char| c.is_ascii_uppercase()) {
                p.classes.insert((t.to_string(), false));
            }
        }
        _ => {}
    }
    for c in children(n) {
        walk(c, src, &inner_owner, &inner_from, p, seen, depth + 1);
    }
}

fn children(n: Node) -> Vec<Node> {
    let mut cursor = n.walk();
    n.named_children(&mut cursor).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(root: &Path, p: &str, t: &str) {
        std::fs::create_dir_all(root.join(p).parent().unwrap()).unwrap();
        std::fs::write(root.join(p), t).unwrap();
    }

    #[test]
    fn scripts_and_scenes_link_only_to_what_is_there() {
        let tmp = tempfile::tempdir().unwrap();
        let r = tmp.path();
        put(
            r,
            "xr/project.godot",
            "[autoload]\nBus=\"*res://scripts/bus.gd\"\n",
        );
        put(r, "xr/main.tscn", "[ext_resource type=\"Script\" path=\"res://scripts/hud.gd\" id=\"1\"]\n[ext_resource path=\"res://gone.gd\" id=\"2\"]\n");
        put(r, "xr/scripts/bus.gd", "class_name Bus\nextends Node\nsignal sent(x)\nconst MAX = 3\nstatic func emit_all() -> void:\n\tpass\n");
        put(r, "xr/scripts/hud.gd", "extends \"res://scripts/bus.gd\"\nconst Theme = preload(\"res://scripts/theme.gd\")\nfunc _ready():\n\tBus.emit_all()\n\tdraw()\n\tself.draw()\n\tmissing()\n\tprint(\"see res://main.tscn for more\")\nfunc draw():\n\tvar local_only = 1\nclass Row:\n\tfunc fill():\n\t\tpass\n");
        put(r, "other/project.godot", "");
        put(r, "other/a.gd", "func f():\n\tBus.emit_all()\n");
        let mut rels: Vec<String> = [
            "xr/project.godot",
            "xr/main.tscn",
            "xr/scripts/bus.gd",
            "xr/scripts/hud.gd",
            "other/project.godot",
            "other/a.gd",
        ]
        .map(String::from)
        .to_vec();
        rels.sort();
        let out = records(r, &rels, &Graph::new(true, false));
        let edges: BTreeSet<String> = out
            .edges
            .iter()
            .map(|(u, v, a)| {
                format!(
                    "{} {} {}",
                    u.as_str().unwrap(),
                    a["relation"].as_str().unwrap(),
                    v.as_str().unwrap()
                )
                .replace("file:", "")
            })
            .collect();
        let has = |e: &str| assert!(edges.contains(e), "{e} not in {edges:#?}");
        has("xr/project.godot imports_from xr/scripts/bus.gd");
        has("xr/main.tscn imports_from xr/scripts/hud.gd");
        has("xr/scripts/hud.gd inherits xr/scripts/bus.gd");
        has("xr/scripts/hud.gd#_ready calls xr/scripts/bus.gd#emit_all");
        has("xr/scripts/hud.gd#_ready calls xr/scripts/hud.gd#draw");
        has("xr/scripts/hud.gd contains xr/scripts/hud.gd#Row");
        has("xr/scripts/hud.gd#Row method xr/scripts/hud.gd#Row.fill");
        has("xr/scripts/bus.gd contains xr/scripts/bus.gd#sent");
        has("xr/scripts/bus.gd contains xr/scripts/bus.gd#MAX");
        let dangling = |e: &&String| {
            e.contains("gone.gd")
                || e.contains("theme.gd")
                || e.contains("missing")
                || e.contains("local_only")
                || e.contains("hud.gd imports_from xr/main")
                || (e.starts_with("other/") && e.contains("bus.gd"))
        };
        assert_eq!(
            edges.iter().filter(dangling).collect::<Vec<_>>(),
            Vec::<&String>::new()
        );
        assert_eq!(
            out.nodes
                .iter()
                .filter(|(_, a)| a["type"] == "file")
                .count(),
            rels.len()
        );
    }

    /// Broken input makes the parser's error recovery quadratic: a megabyte of
    /// quotes is minutes of work.
    #[test]
    fn a_script_that_takes_too_long_is_left_as_a_file() {
        let limit = Duration::from_millis(200);
        let (mut slow, mut sound) = (Parsed::default(), Parsed::default());
        let started = Instant::now();
        script(&"\"".repeat(1 << 20), &mut slow, limit);
        assert!(started.elapsed() < 20 * limit, "{:?}", started.elapsed());
        script("func f():\n\tpass\n", &mut sound, 100 * limit);
        assert_eq!((slow.symbols.len(), sound.symbols.len()), (0, 1));
    }

    /// The walk is recursive; a thread of the pool has two megabytes of stack.
    #[test]
    fn deep_nesting_does_not_overflow_the_stack() {
        let deep = format!(
            "func f():\n\tvar a = {}1{}\nfunc g():\n\tpass\n",
            "[".repeat(20_000),
            "]".repeat(20_000)
        );
        let run = move || {
            let mut p = Parsed::default();
            script(&deep, &mut p, PARSE_TIME);
            p.symbols.len()
        };
        let thread = std::thread::Builder::new().stack_size(2 << 20);
        assert_eq!(thread.spawn(run).unwrap().join().unwrap(), 2);
    }

    #[test]
    fn a_changed_script_links_to_files_already_in_the_graph() {
        let tmp = tempfile::tempdir().unwrap();
        let r = tmp.path();
        put(r, "project.godot", "");
        put(r, "a.gd", "class_name A\nfunc go():\n\tpass\n");
        put(r, "b.gd", "func f():\n\tA.go()\n");
        let mut g = Graph::new(true, false);
        for (id, a) in records(r, &["a.gd".into()], &g).nodes {
            g.add_node(id, a).unwrap();
        }
        let out = records(r, &["b.gd".into()], &g);
        assert!(out
            .edges
            .iter()
            .any(|(u, v, _)| u == "file:b.gd#f" && v == "file:a.gd#go"));
        assert!(out
            .edges
            .iter()
            .any(|(u, v, _)| u == "file:b.gd" && v == "file:a.gd"));
    }

    #[test]
    fn a_script_says_what_it_declares_and_never_links_to_itself() {
        let tmp = tempfile::tempdir().unwrap();
        let r = tmp.path();
        put(r, "project.godot", "");
        put(r, "a.gd", "class_name A\nconst ME = preload(\"res://a.gd\")\nfunc f():\n\tconst INNER = 1\n\tself.g()\n\tf()\nfunc g():\n\tA.f()\nclass Row:\n\tvar v = g()\n");
        put(r, "b.gd", "extends A\n");
        let out = records(r, &["a.gd".into(), "b.gd".into()], &Graph::new(true, false));
        let named = |k: &str| out.nodes.iter().any(|(id, _)| id == k);
        assert!(named("file:a.gd#ME") && !named("file:a.gd#INNER"));
        let edges: BTreeSet<(&str, &str, &str)> = out
            .edges
            .iter()
            .map(|(u, v, a)| {
                let relation = a["relation"].as_str().unwrap();
                (u.as_str().unwrap(), relation, v.as_str().unwrap())
            })
            .collect();
        assert!(edges.contains(&("file:a.gd#f", "calls", "file:a.gd#g")));
        assert!(edges.contains(&("file:a.gd#Row", "calls", "file:a.gd#g")));
        assert!(
            edges.contains(&("file:a.gd#g", "calls", "file:a.gd#f")),
            "by its own class name"
        );
        assert!(edges.contains(&("file:b.gd", "inherits", "file:a.gd")));
        assert!(edges.iter().all(|(u, _, v)| u != v), "{edges:?}");
    }
}
