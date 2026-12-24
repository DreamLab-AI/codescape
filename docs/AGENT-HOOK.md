# Showing your agents on the map

`codescape-hook` is a small program that Claude Code runs as a hook. It reads
the hook's JSON on stdin, keeps a label, the kind of action and the file paths
inside repositories you have mapped, and posts them to the ingest listener
(`:4101`). Everything else is discarded on the machine. Decision:
[ADR-0002](adr/ADR-0002-live-agents-from-claude-code-hooks.md).

The map is open to anyone who can reach it. Read
[What is sent](#what-is-sent) before installing.

## Before you start

1. **The ingest listener must be on.** Start the server with
   `CODESCAPE_INGEST_TOKEN_FILE`. `GET /api/health` then reports
   `"agent_feed": true`.
2. **The workspace must be able to reach `:4101`.** The deployment contract
   never publishes it: it is reachable on the Codescape container network only.
   A workspace outside that network needs a route the host operator chooses
   (for example a loopback-only publish on the same machine). Do not expose it
   to the LAN: the token travels in clear HTTP.
3. **The workspace user must be able to read the token**, from a file only it
   can read (`chmod 600`).

## Install

```bash
cargo install --path crates/codescape-hook --locked   # ~/.cargo/bin/codescape-hook
mkdir -p ~/.config/codescape-hook
```

`~/.config/codescape-hook/config.json`:

```json
{
  "url": "http://127.0.0.1:4101",
  "token_file": "~/.config/codescape-hook/token",
  "label": "claude",
  "paths": [
    { "from": "/projects/codescape", "to": "/repos/estate/codescape" },
    { "from": "~/workspace/wt/codescape-*", "to": "/repos/estate/codescape" }
  ]
}
```

| Field | Meaning |
|---|---|
| `url` | The ingest listener, plain `http://host:port`, or `unix:/path/to.sock` for a relay's socket (a workspace with no network of its own) |
| `token_file` | The file holding the bearer token |
| `label` | First part of each agent's name (default `claude`; letters, digits, `-`, `_`) |
| `paths[].from` | A checkout as the agent sees it. `~/` is your home. A final `*` matches the rest of one directory name, for worktrees. Your home directory, or one above it, is never taken as a repository |
| `paths[].to` | The server's mount of that repository (the right-hand side of a `--repo label=/path`), or `""` to send paths relative to the repository root. A target under a home directory is ignored |
| `custom_agent_types` | `true` also names subagents of a type you or a plugin defined. By default those are `agent-xxxxxx`, and only Claude Code's own types (`Explore`, `Plan`, `general-purpose`, …) are named |
| `report_outside` | `true` also shows sessions working outside every mapped repository (label and action only) |

The longest matching `from` wins. Because the hook does the mapping, the server
needs no `CODESCAPE_PATH_MAP` entry for it.

The configuration is found at `--config <file>`, else `CODESCAPE_HOOK_CONFIG`,
else `$XDG_CONFIG_HOME/codescape-hook/config.json`, else
`~/.config/codescape-hook/config.json`.

## Claude Code settings

Merge into `~/.claude/settings.json`, with the real path to the binary. Every
event that happens during work runs `async`, so the agent never waits for it.
Two run in the foreground: `Interrupt`, where Claude Code ignores `async` and
you can type on meanwhile, and `SessionEnd`, because background hooks are
killed when the session closes. If the server is unreachable, closing a session
takes up to 0.9 s longer. That limit is the hook's own: Claude Code does not
enforce `timeout` on `async` hooks, and gives `SessionEnd` hooks 1.5 s in all.

```json
{
  "hooks": {
    "SessionStart": [{ "matcher": "startup|resume|clear|fork", "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "UserPromptSubmit": [{ "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "PreToolUse": [{ "matcher": "Bash|PowerShell|Agent", "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "PostToolUse": [{ "matcher": "*", "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "PostToolUseFailure": [{ "matcher": "*", "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "SubagentStart": [{ "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "SubagentStop": [{ "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "Stop": [{ "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "StopFailure": [{ "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "async": true, "timeout": 5 } ] }],
    "Interrupt": [{ "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "timeout": 2 } ] }],
    "SessionEnd": [{ "hooks": [
      { "type": "command", "command": "/home/you/.cargo/bin/codescape-hook", "args": [], "timeout": 2 } ] }]
  }
}
```

Event names and fields follow the
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks) as read on
2026-12-23, and were checked against the input Claude Code 2.1.354 really sends. `Interrupt` needs Claude Code 2.1.335 or later; drop that block on
an older version.

The hook always exits 0 and never writes to stdout or stderr, so it cannot
block a tool call or add to the conversation. With no configuration it does
nothing. Nothing is queued or retried: if the server is away, the event is lost.

## What is sent

One `POST /ingest/v1/activity` per event:

```json
{"actor":"claude-3f9a/Explore-0b71e4","kind":"agent","event":"post_tool_use",
 "parent":"claude-3f9a","tool":"Read",
 "paths":["/repos/estate/codescape/client/src/store.ts"],"ts_ms":1798059156139}
```

| Field | Content |
|---|---|
| `actor` | your `label`, four characters of the session id; for a subagent, `/`, its built-in type (else `agent`) and six hex digits made from its id |
| `parent` | a subagent's session name |
| `event` | `pre_tool_use`, `post_tool_use`, `user_prompt`, `session_start`, `stop` or `leave` |
| `tool` | one of `Read`, `Search`, `Edit`, `Write`, `Bash`, `Agent`, `Web`, `Tool` |
| `paths` | at most one file, from the file tool's own path argument, inside a mapped repository |
| `kind`, `ts_ms` | `agent`, and the time |

The token goes in the `Authorization` header to the configured address and
nowhere else. No redirect or proxy is followed.

**Never sent**: prompts, assistant answers, commands, search patterns, URLs,
file contents, tool output, errors, environment values, working directories,
transcript paths, real tool names (an MCP tool's name says what you are
connected to), or any path that

- is outside every mapped repository, including through a symlink, or is written with `..`;
- does not exist, or is a directory (a mistyped path could be any words);
- git ignores, by any `.gitignore`, `info/exclude` or your global excludes. A new file that is not ignored is sent before it is tracked;
- has a hidden component (`.env`, `.ssh`, `.git`, `.claude`; `.github` is allowed);
- looks like a place for keys: any component containing `secret`, `credential` or `passw`, names starting `id_rsa` and the like, key and secret file types (`.pem`, `.key`, `.p12`, `.kdbx`, `.env`, `.tfvars`, …), and data files called after a token or key (`api-token.txt`);
- contains control, invisible or text-reordering characters.

This is a filter on names, not a guarantee: a file called `acquisition-of-acme.md`
that git tracks or would track is sent.

A session whose working directory and files are all outside the map sends only
`leave` events, which name nobody the server has not already seen.

To weigh: **file names** inside mapped repositories are shown to everyone who
can see the map, and `label` and, if you turn it on, `custom_agent_types` show
words someone chose. The server additionally names to browsers only files that
are in its graph, so a configuration file is not named unless the server was
started with `CODESCAPE_SHOW_CONFIG_FILES` (the hook still sends the path).

## What you see

The **Agents** panel lists each session with its subagents, what each is doing
and in which file, and how long ago. Press a row to follow it; choosing
something else stops following. On the map each agent is a ring at its file with
a name tag and a short fading trail; a subagent wears its session's colour. An
agent silent for two minutes fades, and leaves after ten, or at once when its
session or subagent ends. If nothing has ever arrived the panel says **No agent
feed**, so a quiet timeline is not read as idle agents.
