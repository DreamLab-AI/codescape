//! The built binary against a loopback listener: what crosses the wire, and
//! that the hook never slows or breaks its caller.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const TOKEN: &str = "tok-0123456789abcdef0123456789abcdef";
/// Marks every value that must never be transmitted.
const SECRET: &str = "S3CR3T";

struct Rig {
    dir: tempfile::TempDir,
    repo: PathBuf,
    config: PathBuf,
    requests: mpsc::Receiver<String>,
}

fn listen() -> (u16, mpsc::Receiver<String>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { break };
            s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            while let Ok(n) = s.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&buf);
                if let Some(end) = text.find("\r\n\r\n") {
                    let want = text
                        .lines()
                        .find_map(|l| l.strip_prefix("Content-Length: "))
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(0);
                    if buf.len() >= end + 4 + want {
                        break;
                    }
                }
            }
            let _ = s.write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n");
            let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
        }
    });
    (port, rx)
}

fn write_config(
    dir: &Path,
    url: &str,
    paths: serde_json::Value,
    extra: serde_json::Value,
) -> PathBuf {
    std::fs::write(dir.join("token"), format!("{TOKEN}\n")).unwrap();
    let mut c = serde_json::json!({"url": url, "token_file": dir.join("token"), "paths": paths, "label": "claude"});
    for (k, v) in extra.as_object().unwrap() {
        c[k] = v.clone();
    }
    let p = dir.join("config.json");
    std::fs::write(&p, c.to_string()).unwrap();
    p
}

fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let repo = root.join(format!("home-{SECRET}/proj"));
    std::fs::create_dir_all(repo.join("src")).unwrap();
    std::fs::write(repo.join("src/a.rs"), "fn a() {}").unwrap();
    let (port, requests) = listen();
    let config = write_config(
        &root,
        &format!("http://127.0.0.1:{port}"),
        serde_json::json!([{"from": repo, "to": "/repos/proj"}]),
        serde_json::json!({}),
    );
    Rig {
        dir,
        repo,
        config,
        requests,
    }
}

/// Run the hook; assert it is silent and exits 0; return how long it took.
fn run_with(config: Option<&Path>, stdin: &[u8]) -> Duration {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_codescape-hook"));
    cmd.env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(c) = config {
        cmd.arg("--config").arg(c);
    }
    let start = Instant::now();
    let mut child = cmd.spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    let _ = input.write_all(stdin);
    drop(input);
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(0), "always exit 0");
    assert!(
        out.stdout.is_empty(),
        "stdout: {}",
        String::from_utf8_lossy(&out.stdout)
    );
    assert!(
        out.stderr.is_empty(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    start.elapsed()
}

impl Rig {
    fn run(&self, input: serde_json::Value) {
        run_with(Some(&self.config), input.to_string().as_bytes());
    }

    /// The body of the one request sent, checked for the token header.
    fn body(&self) -> serde_json::Value {
        let req = self
            .requests
            .recv_timeout(Duration::from_secs(2))
            .expect("a request");
        assert!(
            req.starts_with("POST /ingest/v1/activity HTTP/1.1\r\n"),
            "{req}"
        );
        assert!(req.contains(&format!("Authorization: Bearer {TOKEN}\r\n")));
        let (_, body) = req.split_once("\r\n\r\n").unwrap();
        assert!(!body.contains(SECRET), "leaked: {body}");
        assert!(!body.contains(TOKEN), "token in body: {body}");
        serde_json::from_str(body).unwrap()
    }

    fn nothing(&self) {
        assert!(
            self.requests
                .recv_timeout(Duration::from_millis(300))
                .is_err(),
            "nothing may be sent"
        );
    }

    fn hook(&self, event: &str, extra: serde_json::Value) -> serde_json::Value {
        let mut v = serde_json::json!({
            "session_id": "3f9a1c22-9d1e-4a5b-8c11-000000000000",
            "transcript_path": format!("/home/{SECRET}/.claude/t.jsonl"),
            "cwd": self.repo,
            "permission_mode": "default",
            "hook_event_name": event,
        });
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        v
    }

    fn tool(&self, name: &str, input: serde_json::Value) -> serde_json::Value {
        self.hook(
            "PostToolUse",
            serde_json::json!({"tool_name": name, "tool_input": input,
                "tool_response": {"stdout": SECRET, "content": SECRET}, "error": SECRET}),
        )
    }
}

fn keys(v: &serde_json::Value) -> Vec<&str> {
    let mut k: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
    k.sort_unstable();
    k
}

#[test]
fn an_edit_sends_label_action_and_mapped_path_only() {
    let r = rig();
    r.run(r.tool(
        "Edit",
        serde_json::json!({"file_path": r.repo.join("src/a.rs"),
        "old_string": SECRET, "new_string": SECRET}),
    ));
    let b = r.body();
    assert_eq!(
        keys(&b),
        ["actor", "event", "kind", "paths", "tool", "ts_ms"]
    );
    assert_eq!(b["actor"], "claude-3f9a");
    assert_eq!(b["kind"], "agent");
    assert_eq!(b["event"], "post_tool_use");
    assert_eq!(b["tool"], "Edit");
    assert_eq!(b["paths"], serde_json::json!(["/repos/proj/src/a.rs"]));
}

#[test]
fn commands_patterns_urls_and_unknown_tool_names_are_never_sent() {
    let r = rig();
    for (tool, input, want) in [
        (
            "Bash",
            serde_json::json!({"command": format!("curl -H {SECRET} {}", r.repo.join("src/a.rs").display()), "description": SECRET}),
            "Bash",
        ),
        (
            "Grep",
            serde_json::json!({"pattern": SECRET, "glob": SECRET}),
            "Search",
        ),
        (
            "Glob",
            serde_json::json!({"pattern": format!("/home/{SECRET}/**")}),
            "Search",
        ),
        (
            "WebFetch",
            serde_json::json!({"url": format!("https://{SECRET}"), "prompt": SECRET}),
            "Web",
        ),
        ("WebSearch", serde_json::json!({"query": SECRET}), "Web"),
        (
            "Agent",
            serde_json::json!({"prompt": SECRET, "description": SECRET}),
            "Agent",
        ),
        (
            &format!("mcp__{SECRET}__send"),
            serde_json::json!({"path": r.repo.join("src/a.rs"), "body": SECRET}),
            "Tool",
        ),
    ] {
        r.run(r.tool(tool, input));
        let b = r.body();
        assert_eq!(b["tool"], want, "{tool}");
        assert_eq!(b["paths"], serde_json::json!([]), "{tool}");
    }
}

#[test]
fn a_prompt_and_an_answer_are_never_sent() {
    let r = rig();
    r.run(r.hook("UserPromptSubmit", serde_json::json!({"prompt": SECRET})));
    let b = r.body();
    assert_eq!(keys(&b), ["actor", "event", "kind", "paths", "ts_ms"]);
    assert_eq!(b["event"], "user_prompt");
    r.run(r.hook(
        "Stop",
        serde_json::json!({"last_assistant_message": SECRET,
        "background_tasks": [{"command": SECRET}]}),
    ));
    assert_eq!(r.body()["event"], "stop");
}

#[test]
fn paths_outside_the_map_are_dropped() {
    let r = rig();
    let root = r.repo.parent().unwrap().to_path_buf();
    std::fs::write(root.join(format!("{SECRET}.txt")), "x").unwrap();
    std::os::unix::fs::symlink(&root, r.repo.join("out")).unwrap();
    std::os::unix::fs::symlink(
        root.join(format!("{SECRET}.txt")),
        r.repo.join("src/leak.txt"),
    )
    .unwrap();
    std::fs::write(r.repo.join(".env"), "x").unwrap();
    let sneaky = [
        format!("/etc/{SECRET}"),
        format!("{}/../{SECRET}.txt", r.repo.display()),
        format!("{}/src/../../{SECRET}.txt", r.repo.display()),
        format!("{}-{SECRET}/a.rs", r.repo.display()),
        format!("{}/out/{SECRET}.txt", r.repo.display()),
        format!("{}/src/leak.txt", r.repo.display()),
        format!("{}/.env", r.repo.display()),
        format!("{}/.ssh/id_{SECRET}", r.repo.display()),
        format!("{}/a\n{SECRET}", r.repo.display()),
        format!("../{SECRET}.txt"),
        format!("{}/src", r.repo.display()),
        r.repo.display().to_string(),
    ];
    for p in sneaky {
        r.run(r.tool("Read", serde_json::json!({"file_path": p})));
        assert_eq!(r.body()["paths"], serde_json::json!([]), "{p:?}");
    }
}

#[test]
fn a_session_outside_every_mapped_repository_stays_invisible() {
    let r = rig();
    let away = format!("/home/{SECRET}/private");
    for (event, extra) in [
        ("SessionStart", serde_json::json!({})),
        ("UserPromptSubmit", serde_json::json!({"prompt": SECRET})),
        (
            "PostToolUse",
            serde_json::json!({"tool_name": "Bash", "tool_input": {"command": SECRET}}),
        ),
        (
            "PostToolUse",
            serde_json::json!({"tool_name": "Read", "tool_input": {"file_path": format!("{away}/x")}}),
        ),
        ("Stop", serde_json::json!({})),
    ] {
        let mut v = r.hook(event, extra);
        v["cwd"] = away.clone().into();
        r.run(v);
        r.nothing();
    }
    // Touching a mapped file from outside does show.
    let mut v = r.tool(
        "Read",
        serde_json::json!({"file_path": r.repo.join("src/a.rs")}),
    );
    v["cwd"] = away.into();
    r.run(v);
    assert_eq!(
        r.body()["paths"],
        serde_json::json!(["/repos/proj/src/a.rs"])
    );
}

#[test]
fn subagents_are_named_after_their_session() {
    let r = rig();
    let sub = serde_json::json!({"agent_id": "agent-7c2b9e001122", "agent_type": "Explore"});
    r.run(r.hook("SubagentStart", sub.clone()));
    let b = r.body();
    assert_eq!(b["event"], "session_start");
    let actor = b["actor"].as_str().unwrap().to_owned();
    assert!(actor.starts_with("claude-3f9a/Explore-"), "{actor}");
    assert_eq!(b["parent"], "claude-3f9a");
    r.run(r.hook("SubagentStop", sub));
    let b = r.body();
    assert_eq!((&b["event"], &b["actor"]), (&"leave".into(), &actor.into()));
    // A hostile agent type cannot smuggle text or break the name's shape.
    r.run(r.hook("SubagentStart", serde_json::json!({"agent_id": "../../x", "agent_type": format!("a b/\n<{}>", "z".repeat(200))})));
    let actor = r.body()["actor"].as_str().unwrap().to_owned();
    assert_eq!(actor.matches('/').count(), 1, "{actor}");
    assert!(
        actor.len() < 64 && !actor.contains(['\n', '<', ' ', '.']),
        "{actor}"
    );
}

#[test]
fn session_end_and_starting_a_command() {
    let r = rig();
    r.run(r.hook(
        "PreToolUse",
        serde_json::json!({"tool_name": "Bash", "tool_input": {"command": SECRET}}),
    ));
    let b = r.body();
    assert_eq!(
        (b["event"].as_str(), b["tool"].as_str()),
        (Some("pre_tool_use"), Some("Bash"))
    );
    // Sent wherever the session now is: it may have changed directory.
    let mut v = r.hook("SessionEnd", serde_json::json!({"reason": "other"}));
    v["cwd"] = format!("/home/{SECRET}").into();
    r.run(v);
    assert_eq!(r.body()["event"], "leave");
}

#[test]
fn worktrees_and_relative_targets() {
    let mut r = rig();
    let root = r.repo.parent().unwrap().to_path_buf();
    let wt = root.join("wt/proj-fix");
    std::fs::create_dir_all(wt.join("src")).unwrap();
    std::fs::write(wt.join("src/a.rs"), "x").unwrap();
    let (port, requests) = listen();
    r.config = write_config(
        r.dir.path(),
        &format!("http://127.0.0.1:{port}"),
        serde_json::json!([{"from": format!("{}/wt/proj-*", root.display()), "to": ""}]),
        serde_json::json!({}),
    );
    r.requests = requests;
    let mut v = r.tool(
        "Write",
        serde_json::json!({"file_path": wt.join("src/a.rs")}),
    );
    v["cwd"] = wt.display().to_string().into();
    r.run(v);
    assert_eq!(r.body()["paths"], serde_json::json!(["src/a.rs"]));

    // A linked worktree obeys the excludes of the repository it belongs to.
    let main = root.join("main/.git");
    std::fs::create_dir_all(main.join("info")).unwrap();
    std::fs::create_dir_all(main.join("worktrees/fix")).unwrap();
    std::fs::write(main.join("info/exclude"), "mine.rs\n").unwrap();
    std::fs::write(main.join("worktrees/fix/commondir"), "../..\n").unwrap();
    let link = format!("gitdir: {}\n", main.join("worktrees/fix").display());
    std::fs::write(wt.join(".git"), link).unwrap();
    for (name, want) in [
        ("mine.rs", serde_json::json!([])),
        ("b.rs", serde_json::json!(["b.rs"])),
    ] {
        std::fs::write(wt.join(name), "x").unwrap();
        let mut v = r.tool("Read", serde_json::json!({"file_path": wt.join(name)}));
        v["cwd"] = wt.display().to_string().into();
        r.run(v);
        assert_eq!(r.body()["paths"], want, "{name}");
    }
}

#[test]
fn a_target_under_a_home_directory_is_never_sent() {
    let mut r = rig();
    let (port, requests) = listen();
    r.config = write_config(
        r.dir.path(),
        &format!("http://127.0.0.1:{port}"),
        serde_json::json!([{"from": r.repo, "to": format!("/home/{SECRET}/proj")}]),
        serde_json::json!({}),
    );
    r.requests = requests;
    r.run(r.tool(
        "Read",
        serde_json::json!({"file_path": r.repo.join("src/a.rs")}),
    ));
    r.nothing();
}

#[test]
fn silent_and_harmless_when_unconfigured_or_fed_rubbish() {
    let r = rig();
    run_with(None, b"{\"session_id\":\"x\"}");
    run_with(Some(Path::new("/nonexistent/config.json")), b"{}");
    for junk in [
        &b""[..],
        b"not json",
        b"[1,2]",
        b"{\"session_id\":5}",
        &[0xff; 100],
        &b"[".repeat(100_000),
    ] {
        run_with(Some(&r.config), junk);
    }
    // A very large tool response is skipped over, not choked on.
    let mut big = r.tool(
        "Read",
        serde_json::json!({"file_path": r.repo.join("src/a.rs")}),
    );
    big["tool_response"] = "x".repeat(3 << 20).into();
    r.run(big);
    assert_eq!(r.body()["tool"], "Read");
    r.nothing();
}

#[test]
fn a_dead_or_silent_server_costs_almost_nothing() {
    let r = rig();
    let input = r.hook("Stop", serde_json::json!({})).to_string();
    // Accepts and never answers.
    let mute = TcpListener::bind("127.0.0.1:0").unwrap();
    for url in [
        format!("http://127.0.0.1:{}", mute.local_addr().unwrap().port()),
        "http://127.0.0.1:1".into(),
        "http://192.0.2.1:4101".into(),
        "https://127.0.0.1:1".into(),
        "nonsense".into(),
    ] {
        let c = write_config(
            r.dir.path(),
            &url,
            serde_json::json!([{"from": r.repo, "to": ""}]),
            serde_json::json!({}),
        );
        let took = run_with(Some(&c), input.as_bytes());
        assert!(took < Duration::from_millis(1400), "{url}: {took:?}");
    }
}

#[test]
fn a_stdin_left_open_does_not_hang_the_agent() {
    let r = rig();
    let start = Instant::now();
    let mut child = Command::new(env!("CARGO_BIN_EXE_codescape-hook"))
        .env_clear()
        .arg("--config")
        .arg(&r.config)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let _held = child.stdin.take();
    assert_eq!(child.wait().unwrap().code(), Some(0));
    assert!(start.elapsed() < Duration::from_millis(1400));
}

#[test]
fn a_custom_subagent_type_is_free_text_and_stays_private() {
    let mut r = rig();
    let sub = |t: &str| serde_json::json!({"agent_id": "a85789c57b89b7ec0", "agent_type": t});
    let kind = |r: &Rig| {
        let b = r.body();
        let actor = b["actor"].as_str().unwrap().to_owned();
        let (_, name) = actor.split_once('/').unwrap();
        name.rsplit_once('-').unwrap().0.to_owned()
    };
    for (given, shown) in [
        ("Explore", "Explore"),
        ("general-purpose", "general-purpose"),
        ("acme-takeover", "agent"),
        ("my-plugin:reviewer", "agent"),
        ("", "agent"),
    ] {
        r.run(r.hook("SubagentStart", sub(given)));
        assert_eq!(kind(&r), shown, "{given:?}");
    }
    // The owner may ask for them.
    let (port, requests) = listen();
    r.config = write_config(
        r.dir.path(),
        &format!("http://127.0.0.1:{port}"),
        serde_json::json!([{"from": r.repo, "to": "/repos/proj"}]),
        serde_json::json!({"custom_agent_types": true}),
    );
    r.requests = requests;
    r.run(r.hook("SubagentStart", sub("acme-takeover")));
    assert_eq!(kind(&r), "acme-takeover");
}

/// Claude Code 2.1.354 sends `a` and sixteen hex digits, and a teammate's id
/// holds its chosen name.
#[test]
fn subagent_ids_tell_many_apart_and_never_show_their_text() {
    let r = rig();
    let mut actors = std::collections::HashSet::new();
    // All share their first four characters.
    let ids: Vec<String> = (0..40).map(|i| format!("a857{i:013x}")).collect();
    for id in &ids {
        r.run(r.hook(
            "SubagentStart",
            serde_json::json!({"agent_id": id, "agent_type": "Explore"}),
        ));
        actors.insert(r.body()["actor"].as_str().unwrap().to_owned());
    }
    assert_eq!(actors.len(), ids.len(), "two subagents became one");
    r.run(r.hook(
        "SubagentStart",
        serde_json::json!({"agent_id": "merger@acme", "agent_type": "Explore"}),
    ));
    let actor = r.body()["actor"].as_str().unwrap().to_owned();
    assert!(!actor.contains("merg"), "{actor}");
}

/// Everything here is inside the mapped repository.
#[test]
fn names_of_secret_ignored_and_absent_files_are_never_sent() {
    let r = rig();
    let git = |dir: &Path| std::fs::create_dir_all(dir.join(".git/info")).unwrap();
    git(&r.repo);
    let put = |p: &str, text: &str| {
        let p = r.repo.join(p);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    };
    put(".gitignore", "build/\n*.log\n!keep.log\n");
    put("src/.gitignore", "/local-*.rs\n");
    put(".git/info/exclude", "mine.txt\n");
    let refused = [
        // Where keys live.
        "key.pem",
        "deploy/ID_RSA",
        "credentials.json",
        "src/aws-credentials.yaml",
        "secrets/acme.txt",
        "config/Secret_Acme.toml",
        "prod.env",
        "passwords.txt",
        "api-token.txt",
        "infra/prod.tfvars",
        "wallet.kdbx",
        // Ignored by git: at the root, in a directory, below, and privately.
        "build/acme/x.rs",
        "acme.log",
        "src/local-acme.rs",
        "mine.txt",
        // Would read as another name on screen.
        "src/a\u{202e}sr.rs",
        "src/a\u{200b}.rs",
    ];
    for p in refused {
        put(p, "x");
    }
    for p in refused.into_iter().chain(["src/what I am working on"]) {
        for event in ["PostToolUse", "PostToolUseFailure"] {
            let mut v = r.tool("Read", serde_json::json!({"file_path": r.repo.join(p)}));
            v["hook_event_name"] = event.into();
            r.run(v);
            assert_eq!(r.body()["paths"], serde_json::json!([]), "{p:?}");
        }
    }
    // Ordinary files still show, tracked or not yet.
    for p in [
        "src/a.rs",
        "src/tokenizer.rs",
        "src/token.rs",
        "keep.log",
        "docs/caf\u{e9} notes.md",
        ".github/ci.yml",
        "nested/local-a.rs",
    ] {
        put(p, "x");
        r.run(r.tool("Read", serde_json::json!({"file_path": r.repo.join(p)})));
        assert_eq!(
            r.body()["paths"],
            serde_json::json!([format!("/repos/proj/{p}")])
        );
    }
}

/// `link/../x` is not `x` when `link` leads elsewhere.
#[test]
fn a_parent_step_after_a_symlink_names_nothing() {
    let r = rig();
    let root = r.repo.parent().unwrap();
    std::fs::create_dir_all(root.join("private/dir")).unwrap();
    std::fs::write(root.join("private/plan.txt"), "x").unwrap();
    std::fs::write(r.repo.join("plan.txt"), "x").unwrap();
    std::os::unix::fs::symlink(root.join("private/dir"), r.repo.join("link")).unwrap();
    let p = format!("{}/link/../plan.txt", r.repo.display());
    r.run(r.tool("Grep", serde_json::json!({"path": p, "pattern": "x"})));
    assert_eq!(r.body()["paths"], serde_json::json!([]));
}

#[test]
fn a_wide_mapping_does_not_open_the_home_directory() {
    let mut r = rig();
    let home = r.repo.parent().unwrap().to_path_buf();
    for p in [".ssh/config", ".aws/x", "docs/diary.md", "proj/src/a.rs"] {
        std::fs::create_dir_all(home.join(p).parent().unwrap()).unwrap();
        std::fs::write(home.join(p), "x").unwrap();
    }
    let above = home.parent().unwrap().display().to_string();
    for (from, file, sent) in [
        (format!("{}/*", home.display()), ".ssh/config", false),
        (format!("{}/*", home.display()), "proj/src/a.rs", true),
        (home.display().to_string(), "docs/diary.md", false),
        (format!("{above}/*"), "docs/diary.md", false),
        (above.clone(), "docs/diary.md", false),
    ] {
        let (port, requests) = listen();
        r.config = write_config(
            r.dir.path(),
            &format!("http://127.0.0.1:{port}"),
            serde_json::json!([{"from": from, "to": ""}]),
            serde_json::json!({"report_outside": true}),
        );
        r.requests = requests;
        let input = r.tool("Read", serde_json::json!({"file_path": home.join(file)}));
        let mut child = Command::new(env!("CARGO_BIN_EXE_codescape-hook"))
            .env_clear()
            .env("HOME", &home)
            .arg("--config")
            .arg(&r.config)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(input.to_string().as_bytes()).unwrap();
        drop(stdin);
        child.wait().unwrap();
        let paths = r.body()["paths"].as_array().unwrap().len();
        assert_eq!(paths, usize::from(sent), "{from} {file}");
    }
}

/// Claude Code writes the whole event before it looks at the exit code; a hook
/// that left early would break its pipe.
#[test]
fn all_input_is_read_even_when_none_is_wanted() {
    let r = rig();
    let big = vec![b' '; 33 << 20];
    for config in [Path::new("/nonexistent/config.json"), &r.config] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_codescape-hook"))
            .env_clear()
            .arg("--config")
            .arg(config)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let written = child.stdin.take().unwrap().write_all(&big);
        assert!(written.is_ok(), "{config:?}: {written:?}");
        assert_eq!(child.wait().unwrap().code(), Some(0));
    }
}

/// Background hooks overlap, and the server orders events by this time.
#[test]
fn an_event_is_timed_from_when_the_hook_started() {
    let r = rig();
    let ms = || {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        t.unwrap().as_millis() as u64
    };
    let mut child = Command::new(env!("CARGO_BIN_EXE_codescape-hook"))
        .arg("--config")
        .arg(&r.config)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    std::thread::sleep(Duration::from_millis(500));
    let fed = ms();
    let input = r.hook("Stop", serde_json::json!({})).to_string();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(input.as_bytes()).unwrap();
    drop(stdin);
    child.wait().unwrap();
    let sent = r.body()["ts_ms"].as_u64().unwrap();
    assert!(sent + 200 < fed, "timed {sent}, input at {fed}");
}

#[test]
fn a_path_argument_of_another_shape_does_not_lose_the_event() {
    let r = rig();
    for path in [
        serde_json::json!(["a", "b"]),
        serde_json::json!({"x": 1}),
        serde_json::json!(null),
    ] {
        let input = serde_json::json!({"path": path, "file_path": path});
        r.run(r.tool("mcp__files__read", input));
        let b = r.body();
        assert_eq!(b["tool"], "Tool");
        assert_eq!(b["paths"], serde_json::json!([]));
    }
}

/// `localhost` may name `::1` before the address the server listens on.
#[test]
fn every_address_of_the_host_is_tried() {
    let mut r = rig();
    let (port, requests) = listen();
    r.config = write_config(
        r.dir.path(),
        &format!("http://localhost:{port}"),
        serde_json::json!([{"from": r.repo, "to": ""}]),
        serde_json::json!({}),
    );
    r.requests = requests;
    r.run(r.hook("Stop", serde_json::json!({})));
    assert_eq!(r.body()["event"], "stop");
}

#[test]
fn a_redirect_is_not_followed() {
    let r = rig();
    let elsewhere = TcpListener::bind("127.0.0.1:0").unwrap();
    elsewhere.set_nonblocking(true).unwrap();
    let front = TcpListener::bind("127.0.0.1:0").unwrap();
    let to = elsewhere.local_addr().unwrap();
    let url = format!("http://{}", front.local_addr().unwrap());
    let served = std::thread::spawn(move || {
        let (mut s, _) = front.accept().unwrap();
        let _ = s.read(&mut [0u8; 4096]);
        let answer =
            format!("HTTP/1.1 307 T\r\nLocation: http://{to}/\r\nContent-Length: 0\r\n\r\n");
        s.write_all(answer.as_bytes()).unwrap();
    });
    let c = write_config(
        r.dir.path(),
        &url,
        serde_json::json!([{"from": r.repo, "to": ""}]),
        serde_json::json!({}),
    );
    run_with(
        Some(&c),
        r.hook("Stop", serde_json::json!({})).to_string().as_bytes(),
    );
    served.join().unwrap();
    assert!(elsewhere.accept().is_err(), "the token went elsewhere");
}

#[test]
fn a_burst_against_a_server_that_never_answers_stays_quick() {
    let r = rig();
    let mute = TcpListener::bind("127.0.0.1:0").unwrap();
    let c = write_config(
        r.dir.path(),
        &format!("http://{}", mute.local_addr().unwrap()),
        serde_json::json!([{"from": r.repo, "to": ""}]),
        serde_json::json!({}),
    );
    let input = r.hook("Stop", serde_json::json!({})).to_string();
    std::thread::scope(|s| {
        for _ in 0..100 {
            s.spawn(|| {
                let took = run_with(Some(&c), input.as_bytes());
                assert!(took < Duration::from_millis(2500), "{took:?}");
            });
        }
    });
}

#[test]
fn a_token_that_could_add_a_header_is_not_used() {
    let r = rig();
    for token in ["tok\r\nX-Other: 1", "two words", "", "t\u{e9}"] {
        std::fs::write(r.dir.path().join("token"), token).unwrap();
        r.run(r.hook("Stop", serde_json::json!({})));
        r.nothing();
    }
}

/// A workspace without a network reaches the listener through a relay's socket.
#[cfg(unix)]
#[test]
fn a_unix_socket_carries_the_same_request() {
    let r = rig();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ingest.sock");
    let l = std::os::unix::net::UnixListener::bind(&path).unwrap();
    let served = std::thread::spawn(move || {
        let (mut s, _) = l.accept().unwrap();
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        while !got.ends_with(b"}") {
            let n = s.read(&mut buf).unwrap();
            assert!(n > 0, "closed before the body ended");
            got.extend_from_slice(&buf[..n]);
        }
        s.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").unwrap();
        String::from_utf8(got).unwrap()
    });
    let config = write_config(
        dir.path(),
        &format!("unix:{}", path.display()),
        serde_json::json!([{"from": r.repo, "to": "/repos/x"}]),
        serde_json::json!({}),
    );
    let input = serde_json::json!({"session_id": "3f9a0000", "cwd": r.repo,
        "hook_event_name": "PostToolUse", "tool_name": "Read",
        "tool_input": {"file_path": r.repo.join("src/a.rs")}});
    run_with(Some(&config), input.to_string().as_bytes());
    let got = served.join().unwrap();
    assert!(
        got.starts_with("POST /ingest/v1/activity HTTP/1.1\r\nHost: codescape\r\n"),
        "{got}"
    );
    assert!(got.contains("Authorization: Bearer "), "{got}");
    assert!(got.contains(r#""paths":["/repos/x/src/a.rs"]"#), "{got}");
}

/// No socket, or a path that is not absolute: silent and quick.
#[cfg(unix)]
#[test]
fn a_missing_or_relative_socket_is_harmless() {
    let r = rig();
    for url in ["unix:/nonexistent/ingest.sock", "unix:ingest.sock", "unix:"] {
        let dir = tempfile::tempdir().unwrap();
        let config = write_config(
            dir.path(),
            url,
            serde_json::json!([{"from": r.repo, "to": "/repos/x"}]),
            serde_json::json!({}),
        );
        let input =
            serde_json::json!({"session_id": "3f9a0000", "cwd": r.repo, "hook_event_name": "Stop"});
        assert!(
            run_with(Some(&config), input.to_string().as_bytes()) < Duration::from_millis(1400),
            "{url}"
        );
    }
}
