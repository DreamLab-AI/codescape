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

use ignore::gitignore::{Gitignore, GitignoreBuilder};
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

/// Where the ingest listener is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// `http://host:port`, kept as `host:port`.
    Tcp(String),
    /// `unix:/path/to.sock`: a socket some relay carries to the listener.
    Unix(PathBuf),
}

impl Target {
    fn parse(url: &str) -> Option<Self> {
        if let Some(path) = url.strip_prefix("unix:") {
            return path.starts_with('/').then(|| Self::Unix(path.into()));
        }
        let authority = url.strip_prefix("http://")?.trim_end_matches('/');
        let ok = |c: char| c.is_ascii_alphanumeric() || ".-:[]_".contains(c);
        (!authority.is_empty() && authority.chars().all(ok))
            .then(|| Self::Tcp(authority.to_owned()))
    }

    /// The `Host` header.
    pub fn host(&self) -> &str {
        match self {
            Self::Tcp(authority) => authority,
            Self::Unix(_) => "codescape",
        }
    }
}

/// A validated configuration.
#[derive(Debug)]
pub struct Config {
    /// Where the ingest listener is.
    pub target: Target,
    token_file: PathBuf,
    mappings: Vec<Mapping>,
    home: Option<PathBuf>,
    label: String,
    custom_agent_types: bool,
    report_outside: bool,
}

impl Config {
    /// Read `file`; `None` (send nothing) when it is absent or unusable.
    pub fn load(file: &Path, home: Option<PathBuf>) -> Option<Self> {
        let raw: ConfigFile = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
        let target = Target::parse(&raw.url)?;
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
            target,
            token_file: PathBuf::from(expand(&raw.token_file.to_string_lossy())),
            mappings,
            home,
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
    /// root directory and the remainder. The longest root wins. A root holding
    /// the home directory is no repository, whatever a pattern matched.
    fn locate(&self, path: &Path) -> Option<(&Mapping, PathBuf, PathBuf)> {
        self.mappings
            .iter()
            .filter_map(|m| {
                let root = match_root(&m.from, path)?;
                if self.home.as_ref().is_some_and(|h| h.starts_with(&root)) {
                    return None;
                }
                let rest = path.strip_prefix(&root).ok()?.to_path_buf();
                Some((m, root, rest))
            })
            .max_by_key(|(_, root, _)| root.as_os_str().len())
    }

    /// The server's name for `path`, or `None` when it must not be sent. Only
    /// files that exist: a missing one's name may be any words at all.
    fn map(&self, path: &str, cwd: Option<&Path>) -> Option<String> {
        if path.len() > 1024 || path.chars().any(deceptive) {
            return None;
        }
        let path = Path::new(path);
        let absolute = normalise(&if path.is_absolute() {
            path.to_path_buf()
        } else {
            cwd?.join(path)
        })?;
        let (mapping, root, rest) = self.locate(&absolute)?;
        let rest = rest.to_str()?;
        if rest.split('/').any(private_name) || !absolute.is_file() {
            return None;
        }
        // A symlink must not name something outside the repository.
        let real = absolute.canonicalize().ok()?;
        if !real.starts_with(root.canonicalize().ok()?) || ignored(&root, &absolute) {
            return None;
        }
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

/// Control characters, and those that hide or reorder text on screen.
fn deceptive(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

/// Whether one component of a path looks like a place for keys: hidden (`.env`,
/// `.ssh`, `.git`), called after secrets, or a key file by its name or type.
fn private_name(name: &str) -> bool {
    const KEY_TYPES: [&str; 18] = [
        "pem", "key", "p8", "p12", "pfx", "jks", "keystore", "kdbx", "ppk", "asc", "gpg", "pgp",
        "age", "ovpn", "env", "tfvars", "tfstate", "htpasswd",
    ];
    const DATA_TYPES: [&str; 9] = [
        "", "txt", "json", "yaml", "yml", "toml", "ini", "conf", "cfg",
    ];
    let name = name.to_lowercase();
    if name.starts_with('.') && name != ".github" {
        return true;
    }
    let (stem, kind) = name.rsplit_once('.').unwrap_or((&name, ""));
    // `token.rs` is code; `token.txt` is a token.
    let holds_token = DATA_TYPES.contains(&kind)
        && stem.split(|c: char| !c.is_alphanumeric()).any(|w| {
            matches!(
                w,
                "token" | "tokens" | "key" | "keys" | "apikey" | "apikeys"
            )
        });
    ["secret", "credential", "passw"]
        .iter()
        .any(|w| name.contains(w))
        || ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]
            .iter()
            .any(|k| name.starts_with(k))
        || KEY_TYPES.contains(&kind)
        || holds_token
}

/// Whether git ignores `file`, by the rules of the repository holding `root`:
/// each directory's `.gitignore`, `info/exclude` and the user's own excludes.
fn ignored(root: &Path, file: &Path) -> bool {
    let top = root
        .ancestors()
        .find(|d| d.join(".git").exists())
        .unwrap_or(root);
    let Ok(rest) = file.strip_prefix(top) else {
        return true;
    };
    let mut exclude = GitignoreBuilder::new(top);
    exclude.add(git_dir(top).join("info/exclude"));
    // Later rules outrank earlier ones.
    let mut rules = vec![Gitignore::global().0];
    rules.extend(exclude.build());
    let mut at = top.to_path_buf();
    let mut parts = rest.components().peekable();
    while let Some(part) = parts.next() {
        rules.push(Gitignore::new(at.join(".gitignore")).0);
        at.push(part);
        let is_dir = parts.peek().is_some();
        let verdict = rules
            .iter()
            .rev()
            .map(|r| r.matched(&at, is_dir))
            .find(|m| !m.is_none());
        // Nothing below an ignored directory can be brought back.
        if verdict.is_some_and(|m| m.is_ignore()) {
            return true;
        }
    }
    false
}

/// The directory shared by a repository's worktrees, where `info/` is.
fn git_dir(top: &Path) -> PathBuf {
    let dot = top.join(".git");
    let linked = std::fs::read_to_string(&dot).ok().and_then(|t| {
        let own = top.join(t.strip_prefix("gitdir:")?.trim());
        let common = std::fs::read_to_string(own.join("commondir")).ok()?;
        Some(own.join(common.trim()))
    });
    linked.unwrap_or(dot)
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
    // As in a shell, `*` does not match a hidden directory.
    let hidden = name.starts_with('.') && stem.is_empty();
    (name.starts_with(stem) && !hidden).then(|| parent.join(name))
}

/// An absolute path without `.`; `None` for one with `..`, which after a
/// symlink does not lead where it reads.
fn normalise(path: &Path) -> Option<PathBuf> {
    let plain = path.is_absolute() && !path.components().any(|c| c == Component::ParentDir);
    plain.then(|| path.components().collect())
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
    #[serde(default, deserialize_with = "text_or_nothing")]
    file_path: Option<String>,
    #[serde(default, deserialize_with = "text_or_nothing")]
    notebook_path: Option<String>,
    #[serde(default, deserialize_with = "text_or_nothing")]
    path: Option<String>,
}

/// MCP tools use these names for lists and objects too.
fn text_or_nothing<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Value {
        Text(String),
        Other(serde::de::IgnoredAny),
    }
    Ok(match Value::deserialize(d)? {
        Value::Text(t) => Some(t),
        Value::Other(_) => None,
    })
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
