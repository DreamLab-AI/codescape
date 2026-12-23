//! What the Codescape agent hook sends, and what it refuses to.
//!
//! The map these reports appear on is open to the local network, so a report is
//! built from an allowlist, never by redacting the hook's input: a label, the
//! kind of action, and file paths inside configured repositories. Prompts,
//! commands, search text, URLs, file contents, tool output and unmapped paths
//! have no field to travel in.

#![forbid(unsafe_code)]

use std::hash::{Hash, Hasher};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The configuration file (JSON).
#[derive(Debug, Deserialize)]
struct ConfigFile {
    url: String,
    token_file: PathBuf,
    #[serde(default)]
    paths: Vec<Mapping>,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    custom_agent_types: bool,
    #[serde(default)]
    report_outside: bool,
}

/// One mapped repository: the checkout as the agent sees it, and as the server does.
#[derive(Debug, Clone, Deserialize)]
pub struct Mapping {
    /// Absolute checkout directory. `~/` is the home directory; a final `*`
    /// matches the rest of that one directory name (`~/wt/codescape-*`).
    pub from: String,
    /// The server's mount of the repository, or empty to send paths relative to
    /// the repository root. A home directory is refused.
    #[serde(default)]
    pub to: String,
}

/// A validated configuration.
#[derive(Debug)]
pub struct Config {
    /// `host:port` of the ingest listener.
    pub authority: String,
    token_file: PathBuf,
    mappings: Vec<Mapping>,
    label: String,
    custom_agent_types: bool,
    report_outside: bool,
}

impl Config {
    /// Read `file`; `None` (send nothing) when it is absent or unusable.
    pub fn load(file: &Path, home: Option<PathBuf>) -> Option<Self> {
        let raw: ConfigFile = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
        let authority = raw.url.strip_prefix("http://")?.trim_end_matches('/');
        if authority.is_empty()
            || !authority
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-:[]_".contains(c))
        {
            return None;
        }
        let expand = |p: &str| match (p.strip_prefix("~/"), &home) {
            (Some(rest), Some(h)) => h.join(rest).to_string_lossy().into_owned(),
            _ => p.to_owned(),
        };
        let mappings = raw
            .paths
            .iter()
            .map(|m| Mapping {
                from: expand(&m.from).trim_end_matches('/').to_owned(),
                to: m.to.trim_end_matches('/').to_owned(),
            })
            .filter(|m| m.from.starts_with('/') && safe_target(&m.to, home.as_deref()))
            .collect();
        let label = slug(raw.label.as_deref().unwrap_or("claude"), 24);
        Some(Self {
            authority: authority.to_owned(),
            token_file: PathBuf::from(expand(&raw.token_file.to_string_lossy())),
            mappings,
            label: if label.is_empty() {
                "claude".into()
            } else {
                label
            },
            custom_agent_types: raw.custom_agent_types,
            report_outside: raw.report_outside,
        })
    }

    /// The bearer token; `None` when unreadable or not a single header-safe word.
    pub fn token(&self) -> Option<String> {
        let t = std::fs::read_to_string(&self.token_file).ok()?;
        let t = t.trim();
        (!t.is_empty() && t.bytes().all(|b| b.is_ascii_graphic())).then(|| t.to_owned())
    }

    /// The mapping holding the absolute, normalised `path`, with the matched
    /// root directory and the remainder. The longest root wins.
    fn locate(&self, path: &Path) -> Option<(&Mapping, PathBuf, PathBuf)> {
        self.mappings
            .iter()
            .filter_map(|m| {
                let root = match_root(&m.from, path)?;
                let rest = path.strip_prefix(&root).ok()?.to_path_buf();
                Some((m, root, rest))
            })
            .max_by_key(|(_, root, _)| root.as_os_str().len())
    }

    /// The server's name for `path`, or `None` when it must not be sent.
    fn map(&self, path: &str, cwd: Option<&Path>) -> Option<String> {
        if path.len() > 1024 || path.chars().any(char::is_control) {
            return None;
        }
        let path = Path::new(path);
        let absolute = if path.is_absolute() {
            path.to_path_buf()
        } else {
            cwd?.join(path)
        };
        let lexical = normalise(&absolute)?;
        let (mapping, root, rest) = self.locate(&lexical)?;
        // Hidden entries (`.env`, `.ssh`, `.git`…) are where keys live.
        let hidden = rest.components().any(|c| {
            let c = c.as_os_str().to_string_lossy();
            c.starts_with('.') && c != ".github"
        });
        if rest.as_os_str().is_empty() || hidden || lexical.is_dir() {
            return None;
        }
        // A symlink must not name something outside the repository.
        if !resolve(&lexical).starts_with(resolve(&root)) {
            return None;
        }
        let rest = rest.to_str()?;
        Some(if mapping.to.is_empty() {
            rest.to_owned()
        } else {
            format!("{}/{rest}", mapping.to)
        })
    }

    fn inside(&self, dir: &Path) -> bool {
        normalise(dir).is_some_and(|d| self.locate(&d).is_some())
    }
}

/// A target that cannot reveal anyone's home directory.
fn safe_target(to: &str, home: Option<&Path>) -> bool {
    if to.is_empty() {
        return true;
    }
    let p = Path::new(to);
    let homes = ["/home", "/root", "/Users", "/var/home"];
    p.is_absolute()
        && !homes.iter().any(|h| p.starts_with(h))
        && !home.is_some_and(|h| h != Path::new("/") && p.starts_with(h))
}

/// The directory of `path` that `from` names, if any.
fn match_root(from: &str, path: &Path) -> Option<PathBuf> {
    let Some(prefix) = from.strip_suffix('*') else {
        return path.starts_with(from).then(|| PathBuf::from(from));
    };
    let (parent, stem) = prefix.rsplit_once('/')?;
    let parent = Path::new(if parent.is_empty() { "/" } else { parent });
    let name = path.strip_prefix(parent).ok()?.components().next()?;
    let name = name.as_os_str().to_str()?;
    name.starts_with(stem).then(|| parent.join(name))
}

/// Resolve `.` and `..` textually; `None` when `..` climbs past the root.
fn normalise(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out.is_absolute().then_some(out)
}

/// Follow symlinks as far as the path exists; keep the rest as written.
fn resolve(path: &Path) -> PathBuf {
    for existing in path.ancestors() {
        if let Ok(real) = existing.canonicalize() {
            let rest = path.strip_prefix(existing).unwrap_or(Path::new(""));
            return if rest.as_os_str().is_empty() {
                real
            } else {
                real.join(rest)
            };
        }
        // A dangling link points somewhere unknown: match nothing.
        if existing.is_symlink() {
            return PathBuf::new();
        }
    }
    path.to_path_buf()
}

/// Letters, digits, `-` and `_` only, at most `max` characters.
fn slug(s: &str, max: usize) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(max)
        .collect()
}

/// Subagent types that come with Claude Code. Any other type is a name someone
/// chose, which can say what they are working on.
const BUILT_IN_TYPES: [&str; 8] = [
    "Explore",
    "Plan",
    "claude",
    "claude-code-guide",
    "fork",
    "general-purpose",
    "statusline-setup",
    "web-fetch",
];

/// Six hex digits that tell a session's subagents apart. Hashed, because ids
/// share their first letter and a teammate's id contains its chosen name.
fn id_tag(id: &str) -> String {
    let mut h = std::hash::DefaultHasher::new();
    id.hash(&mut h);
    format!("{:06x}", h.finish() & 0xff_ffff)
}

/// The fields of a hook event that are read. Everything else, including every
/// prompt, command and result, is skipped by the parser.
#[derive(Debug, Deserialize)]
struct HookInput {
    session_id: String,
    hook_event_name: String,
    #[serde(default)]
    cwd: Option<PathBuf>,
    #[serde(default)]
    agent_id: Option<String>,
    #[serde(default)]
    agent_type: Option<String>,
    #[serde(default)]
    tool_name: Option<String>,
    #[serde(default)]
    tool_input: Option<ToolInput>,
}

#[derive(Debug, Default, Deserialize)]
struct ToolInput {
    #[serde(default)]
    file_path: Option<String>,
    #[serde(default)]
    notebook_path: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

/// The request body: the whole of what leaves the machine.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Report {
    actor: String,
    kind: &'static str,
    event: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool: Option<&'static str>,
    paths: Vec<String>,
    ts_ms: u64,
}

/// The kind of tool, from a closed set: tool names (MCP ones especially) can
/// say what someone is connected to.
fn tool_kind(name: &str) -> &'static str {
    match name {
        "Read" | "NotebookRead" => "Read",
        "Grep" | "Glob" | "LS" => "Search",
        "Edit" | "MultiEdit" | "NotebookEdit" => "Edit",
        "Write" => "Write",
        "Bash" | "PowerShell" => "Bash",
        "Agent" | "Task" => "Agent",
        "WebFetch" | "WebSearch" => "Web",
        _ => "Tool",
    }
}

/// Turn one hook event into a report, or `None` when nothing may be sent.
pub fn report(config: &Config, input: &[u8], now_ms: u64) -> Option<Report> {
    let hook: HookInput = serde_json::from_slice(input).ok()?;
    let event = match hook.hook_event_name.as_str() {
        "PreToolUse" => "pre_tool_use",
        "PostToolUse" | "PostToolUseFailure" => "post_tool_use",
        "UserPromptSubmit" => "user_prompt",
        "SessionStart" | "SubagentStart" => "session_start",
        "Stop" | "StopFailure" | "Interrupt" => "stop",
        "SessionEnd" | "SubagentStop" => "leave",
        _ => return None,
    };
    let session: String = slug(&hook.session_id, 64)
        .chars()
        .filter(|&c| c != '-')
        .take(4)
        .collect();
    if session.is_empty() {
        return None;
    }
    let session = format!("{}-{session}", config.label);
    let (actor, parent) = match hook.agent_id.as_deref() {
        Some(id) => {
            if id.is_empty() {
                return None;
            }
            let id = id_tag(id);
            let kind = hook
                .agent_type
                .as_deref()
                .filter(|t| config.custom_agent_types || BUILT_IN_TYPES.contains(t))
                .map(|t| slug(t, 24))
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| "agent".into());
            (format!("{session}/{kind}-{id}"), Some(session))
        }
        // A session end with no subagent id; `SubagentStop` without one names nobody.
        None if hook.hook_event_name.starts_with("Subagent") => return None,
        None => (session, None),
    };

    let tool = hook.tool_name.as_deref().map(tool_kind);
    let tool = tool.filter(|_| event.ends_with("tool_use"));
    let cwd = hook.cwd.as_deref();
    let mut paths = Vec::new();
    // Only the file tools' own path arguments; never anything parsed out of text.
    if let (Some(tool), Some(input)) = (tool, &hook.tool_input) {
        let named = match tool {
            "Read" | "Edit" | "Write" => input.file_path.as_ref().or(input.notebook_path.as_ref()),
            "Search" => input.path.as_ref(),
            _ => None,
        };
        paths.extend(named.and_then(|p| config.map(p, cwd)));
    }
    // Work elsewhere stays off the map. A departure is always sent, because the
    // session may have changed directory since it appeared.
    let here = config.report_outside || cwd.is_some_and(|d| config.inside(d));
    if paths.is_empty() && !here && event != "leave" {
        return None;
    }
    Some(Report {
        actor,
        kind: "agent",
        event,
        parent,
        tool,
        paths,
        ts_ms: now_ms,
    })
}
