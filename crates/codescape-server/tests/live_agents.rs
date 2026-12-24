//! Agents reported through `:4101`, as a browser sees them: the real binary on
//! loopback, ingest over HTTP, the view over `/ws/events`.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message;

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

struct Server {
    child: Child,
    port: u16,
    ingest: u16,
    dir: tempfile::TempDir,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Server {
    /// Stop this server and start another over the same repository and data.
    fn restart(mut self, extra: &[&str]) -> Server {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let dir = std::mem::replace(&mut self.dir, tempfile::tempdir().unwrap());
        start_in(dir, true, extra)
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn start(with_token: bool) -> Server {
    let dir = tempfile::tempdir().unwrap();
    start_in(dir, with_token, &[])
}

/// Serve `dir/repo` (made here) with `dir/data`, which a second start reuses.
fn start_in(dir: tempfile::TempDir, with_token: bool, extra: &[&str]) -> Server {
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    std::fs::write(repo.join("src/a.rs"), "pub fn a() {}\n").unwrap();
    std::fs::write(repo.join("src/b.rs"), "pub fn b() {}\n").unwrap();
    std::fs::write(repo.join("src/c.rs"), "// @generated\npub fn c() {}\n").unwrap();
    // A file, but none that the graph holds.
    std::fs::write(repo.join("src/acme.key"), "x").unwrap();
    std::fs::write(dir.path().join("token"), TOKEN).unwrap();
    let (port, ingest) = (free_port(), free_port());
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_codescape-server"));
    cmd.env_clear()
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .args(["--bind", "127.0.0.1", "--prefer-cuda", "false"])
        .args(["--port", &port.to_string()])
        .args(["--ingest-port", &ingest.to_string()])
        .arg("--data-dir")
        .arg(dir.path().join("data"))
        .arg("--repo")
        .arg(format!("t={}", repo.display()))
        .args(extra);
    if with_token {
        cmd.arg("--ingest-token-file").arg(dir.path().join("token"));
    }
    let child = cmd.spawn().unwrap();
    let server = Server {
        child,
        port,
        ingest,
        dir,
    };
    let end = Instant::now() + Duration::from_secs(60);
    while TcpStream::connect(("127.0.0.1", port)).is_err()
        || (with_token && TcpStream::connect(("127.0.0.1", ingest)).is_err())
    {
        assert!(Instant::now() < end, "server did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
    server
}

fn http(port: u16, request: String) -> (u16, Value) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    s.write_all(request.as_bytes()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    let status = out.split(' ').nth(1).unwrap().parse().unwrap();
    let body = out.split_once("\r\n\r\n").unwrap().1;
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

impl Server {
    fn health(&self) -> Value {
        http(
            self.port,
            "GET /api/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n".into(),
        )
        .1
    }

    fn get(&self, path: &str) -> Value {
        let request = format!("GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
        let (status, v) = http(self.port, request);
        assert_eq!(status, 200, "{v}");
        v
    }

    fn post(&self, body: Value) -> Value {
        let b = body.to_string();
        let (status, v) = http(
            self.ingest,
            format!(
                "POST /ingest/v1/activity HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{b}",
                b.len()
            ),
        );
        assert_eq!(status, 202, "{v}");
        v
    }

    async fn client(&self, query: &str) -> Client {
        let url = format!("ws://127.0.0.1:{}/ws/events{query}", self.port);
        Client(tokio_tungstenite::connect_async(url).await.unwrap().0)
    }
}

struct Client(
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
);

impl Client {
    /// The next message of `kind` satisfying `want`.
    async fn next(&mut self, kind: &str, want: impl Fn(&Value) -> bool) -> Value {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(Ok(Message::Text(t))) = self.0.next().await {
                    let v: Value = serde_json::from_str(&t).unwrap();
                    if v["type"] == kind && want(&v) {
                        return v;
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {kind} message"))
    }

    async fn send(&mut self, v: Value) {
        self.0.send(Message::Text(v.to_string())).await.unwrap();
    }

    async fn roster(&mut self) -> Value {
        self.next("roster", |_| true).await
    }
}

fn event(actor: &str, event: &str, tool: &str, path: Option<&str>) -> Value {
    json!({"actor": actor, "kind": "agent", "event": event, "tool": tool,
           "paths": path.into_iter().collect::<Vec<_>>()})
}

fn labels(roster: &Value) -> Vec<String> {
    let mut l: Vec<String> = roster["agents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["actor_label"].as_str().unwrap().to_owned())
        .collect();
    l.sort();
    l.dedup();
    l
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_browser_sees_the_agents_and_departures_remove_them() {
    let s = start(true);
    let h = s.health();
    assert_eq!(h["agent_feed"], true);
    assert_eq!(h["last_activity_ms"], Value::Null);

    s.post(event(
        "claude-aaaa",
        "post_tool_use",
        "Edit",
        Some("src/a.rs"),
    ));
    let mut sub = event(
        "claude-aaaa/Explore-1",
        "post_tool_use",
        "Read",
        Some("src/b.rs"),
    );
    sub["parent"] = json!("claude-aaaa");
    s.post(sub.clone());
    s.post(event("claude-aaaa", "pre_tool_use", "Bash", None));
    // A file the graph does not know is not named to browsers.
    s.post(event(
        "claude-bbbb",
        "post_tool_use",
        "Read",
        Some("src/acme.key"),
    ));
    assert!(s.health()["last_activity_ms"].as_u64().unwrap() > 0);

    let mut c = s.client("?name=ann").await;
    let r = c.roster().await;
    assert_eq!(r["feed"], true);
    assert!(r["last_activity_ms"].as_u64().unwrap() > 0);
    assert_eq!(
        labels(&r),
        ["claude-aaaa", "claude-aaaa/Explore-1", "claude-bbbb"]
    );
    let agents = r["agents"].as_array().unwrap();
    let last = |l: &str| agents.iter().rev().find(|a| a["actor_label"] == l).unwrap();
    assert_eq!(last("claude-aaaa")["agent"]["action"], "run");
    assert_eq!(last("claude-aaaa/Explore-1")["agent"]["action"], "read");
    assert_eq!(
        last("claude-aaaa/Explore-1")["agent"]["parent"],
        "claude-aaaa"
    );
    assert_eq!(last("claude-bbbb")["paths"], json!([]));
    assert!(agents.iter().all(|a| a["actor_kind"] == "agent"));
    assert!(agents
        .iter()
        .any(|a| a["actor_label"] == "claude-aaaa" && a["paths"] == json!(["src/a.rs"])));

    // The session ends: it and its subagent leave, and late events stay gone.
    s.post(json!({"actor": "claude-aaaa", "kind": "agent", "event": "leave"}));
    let mut gone = vec![];
    for _ in 0..2 {
        let p = c.next("presence", |v| v["agent"]["action"] == "left").await;
        assert_eq!(p["node_ids"], json!([]));
        gone.push(p["actor_label"].as_str().unwrap().to_owned());
    }
    gone.sort();
    assert_eq!(gone, ["claude-aaaa", "claude-aaaa/Explore-1"]);
    sub["ts_ms"] = json!(1);
    s.post(sub);
    assert_eq!(labels(&s.client("").await.roster().await), ["claude-bbbb"]);
    // So does one from a background hook that overlapped the last.
    s.post(event("claude-aaaa", "stop", "", None));
    assert_eq!(labels(&s.client("").await.roster().await), ["claude-bbbb"]);
    // A resumed session comes back.
    s.post(event("claude-aaaa", "session_start", "", None));
    s.post(event(
        "claude-aaaa",
        "post_tool_use",
        "Read",
        Some("src/a.rs"),
    ));
    assert_eq!(
        labels(&s.client("").await.roster().await),
        ["claude-aaaa", "claude-bbbb"]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_network_client_cannot_pass_itself_off_as_an_agent() {
    let s = start(true);
    s.post(event(
        "claude-aaaa",
        "post_tool_use",
        "Read",
        Some("src/a.rs"),
    ));

    // Its name on the connection.
    let mut c = s.client("?name=Claude-AAAA%20").await;
    let e = c.next("error", |_| true).await;
    assert!(e["message"].as_str().unwrap().contains("agent"), "{e}");
    c.send(json!({"type": "focus", "node_id": 1})).await;
    let p = c.next("presence", |_| true).await;
    assert!(
        p["actor_label"].as_str().unwrap().starts_with("guest-"),
        "{p}"
    );
    assert_eq!(p["actor_kind"], "human");

    // Its name by renaming, and the agent kind under any name.
    for (name, kind) in [
        ("claude-aaaa", "human"),
        ("cla\u{200b}ude-aaaa", "human"),
        ("robot", "agent"),
    ] {
        let mut c = s.client("?name=bob").await;
        c.roster().await;
        c.send(json!({"type": "hello", "name": name, "kind": kind}))
            .await;
        c.next("error", |_| true).await;
        c.send(json!({"type": "focus", "node_id": 1})).await;
        let p = c.next("presence", |v| v["kind"] == "focus").await;
        assert_eq!(
            (p["actor_label"].as_str(), p["actor_kind"].as_str()),
            (Some("bob"), Some("human"))
        );
    }

    // The XR room, as a second member sees it.
    let mut members = vec![];
    for name in ["claude-aaaa", "bob"] {
        let url = format!("ws://127.0.0.1:{}/ws/presence", s.port);
        let mut c = Client(tokio_tungstenite::connect_async(url).await.unwrap().0);
        c.send(json!({"type": "auth", "metadata": {"display_name": name}}))
            .await;
        let joined = c.next("joined", |_| true).await;
        members.push((c, joined));
    }
    let seen = members[1].1["members"].to_string();
    assert!(
        seen.contains("display_name") && !seen.contains("claude-aaaa"),
        "{seen}"
    );

    // The voice socket.
    let url = format!("ws://127.0.0.1:{}/ws/voice?name=claude-aaaa", s.port);
    assert!(tokio_tungstenite::connect_async(url).await.is_err());

    // Nothing a client did changed the agent.
    let r = s.client("").await.roster().await;
    assert_eq!(labels(&r), ["claude-aaaa"]);
}

/// Connected people as `(name, node)`.
fn people(v: &Value) -> Vec<(String, Option<u64>)> {
    v["people"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            assert_eq!(p["actor_kind"], "human");
            let name = p["actor_label"].as_str().unwrap().to_owned();
            (name, p["node_ids"][0].as_u64())
        })
        .collect()
}

fn at(name: &str, node: Option<u64>) -> (String, Option<u64>) {
    (name.into(), node)
}

#[tokio::test(flavor = "multi_thread")]
async fn everyone_is_told_who_is_connected_and_who_has_gone() {
    let s = start(false);
    let mut ann = s.client("?name=ann").await;
    assert_eq!(ann.next("you", |_| true).await["name"], "ann");
    ann.send(json!({"type": "focus", "node_id": 1})).await;
    ann.next("presence", |v| v["kind"] == "focus").await;

    // Whoever comes later sees where the others are.
    let mut bob = s.client("?name=bob").await;
    let mut first = people(&bob.next("people", |v| people(v).len() == 2).await);
    first.sort();
    assert_eq!(first, [at("ann", Some(1)), at("bob", None)]);
    ann.next("people", |v| people(v).len() == 2).await;

    // A second window under the same name is the same person, until both close.
    let second = s.client("?name=ann").await;
    drop(second);
    // A new name replaces the old one.
    bob.send(json!({"type": "hello", "name": "bea", "kind": "human"}))
        .await;
    bob.next("you", |v| v["name"] == "bea").await;
    ann.next("people", |v| {
        let mut p = people(v);
        p.sort();
        p == [at("ann", Some(1)), at("bea", None)]
    })
    .await;

    // Gone at once, and their place with them.
    drop(ann);
    assert_eq!(
        people(&bob.next("people", |v| people(v).len() == 1).await),
        [at("bea", None)]
    );
    let left = bob
        .next("presence", |v| {
            v["actor_label"] == "ann" && v["node_ids"] == json!([])
        })
        .await;
    assert_eq!(left["kind"], "focus");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_is_cleaned_and_the_browser_is_told_what_became_of_it() {
    let s = start(false);
    let mut c = s.client("?name=%3Cb%3EEve%E2%80%AE%3C/b%3E%0A").await;
    assert_eq!(c.next("you", |_| true).await["name"], "bEveb");
    let long = "n".repeat(500);
    for (asked, want, refused) in [
        ("  Ann \u{200b} B ", "Ann B", false),
        ("\u{202e}\u{3164}", "Ann B", true),
        // No agent has been here yet, but these are made like one's name.
        ("claude-12ab", "Ann B", true),
        ("\u{441}laude-12ab", "Ann B", true),
        (long.as_str(), &long[..40], false),
        ("Claude", "Claude", false),
    ] {
        c.send(json!({"type": "hello", "name": asked, "kind": "human"}))
            .await;
        if refused {
            c.next("error", |_| true).await;
        }
        assert_eq!(c.next("you", |_| true).await["name"], *want, "{asked:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_token_there_is_no_feed_and_it_says_so() {
    let s = start(false);
    assert_eq!(s.health()["agent_feed"], false);
    let r = s.client("").await.roster().await;
    assert_eq!(
        (r["feed"].clone(), r["agents"].clone()),
        (json!(false), json!([]))
    );
}

#[test]
fn the_estate_says_what_is_generated_and_shows_no_text() {
    let s = start(false);
    let estate = s.get("/api/graph/estate");
    let snapshot = s.get("/api/graph/snapshot?tier=l1");
    let made = snapshot["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["path"] == "src/c.rs" && n["kind"] == "file")
        .unwrap();
    assert_eq!(
        estate,
        json!({
            "revision": snapshot["revision"],
            "repositories": [],
            "links": [],
            "origins": { made["id"].to_string(): "generated" },
        })
    );
}

/// Every answer a viewer can ask for, as one text.
async fn everything_served(s: &Server) -> String {
    let mut out = vec![s.health().to_string()];
    let snapshot = s.get("/api/graph/snapshot?tier=l2");
    for n in snapshot["nodes"].as_array().unwrap() {
        out.push(s.get(&format!("/api/graph/node/{}", n["id"])).to_string());
    }
    out.push(snapshot.to_string());
    out.push(s.get("/api/graph/estate").to_string());
    out.push(s.get("/api/graph/search?q=zzq&limit=200").to_string());
    out.push(s.get("/api/graph/ontology-refs").to_string());
    let mut c = s.client("?name=ann").await;
    out.push(c.roster().await.to_string());
    for text in ["what is claude doing", "rewind five minutes"] {
        c.send(json!({"type": "command", "text": text})).await;
        out.push(c.next("query", |_| true).await.to_string());
    }
    // What the XR client is sent on connecting.
    let url = format!("ws://127.0.0.1:{}/wss", s.port);
    let mut xr = Client(tokio_tungstenite::connect_async(url).await.unwrap().0);
    let load = json!({"type": "subscribe_position_updates"});
    xr.send(load).await;
    out.push(xr.next("initialGraphLoad", |_| true).await.to_string());
    out.join("\n")
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_names_leave_by_no_route_even_from_an_older_data_directory() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(repo.join("customers-zzq")).unwrap();
    std::fs::write(repo.join("customers-zzq/netrc-zzq.conf"), "x\n").unwrap();
    std::fs::write(repo.join("wg-zzq.conf"), "# @ontology urn:ngm:class:zzq\n").unwrap();
    std::fs::write(repo.join("netrc-zzqhosts"), "x\n").unwrap();
    std::fs::write(repo.join("Cargo.toml"), "[workspace]\n").unwrap();
    std::fs::write(dir.path().join("token"), TOKEN).unwrap();
    // As the version before left it: the names listed, served and logged.
    let shown = ["--show-config-files", "true"];
    let s = start_in(dir, true, &shown);
    let edit = |path| event("claude-aaaa", "post_tool_use", "Edit", Some(path));
    assert_eq!(s.post(edit("wg-zzq.conf"))["nodes"], 1);
    assert!(everything_served(&s).await.contains("wg-zzq.conf"));
    let log =
        |s: &Server| std::fs::read_to_string(s.dir.path().join("data/t/timeline.jsonl")).unwrap();
    assert!(log(&s).contains("wg-zzq.conf"));

    let s = s.restart(&[]);
    let mut live = s.client("?name=bob").await;
    live.roster().await;
    let report = s.post(edit("wg-zzq.conf"));
    assert_eq!(report["nodes"], 0);
    let p = live
        .next("presence", |v| v["actor_label"] == "claude-aaaa")
        .await;
    assert_eq!(p["paths"], json!([]));
    std::fs::write(
        s.dir.path().join("repo/customers-zzq/new-zzq.service"),
        "x\n",
    )
    .unwrap();
    s.post(edit("customers-zzq/new-zzq.service"));
    let served = everything_served(&s).await;
    assert!(!served.contains("netrc-zzqhosts"), "the unmapped summary");
    assert!(!served.contains("zzq"), "{served}");
    assert!(served.contains("Cargo.toml"));
    assert_eq!(s.health()["coverage"]["configuration"], 2);

    // A reference to nothing is only a name, until the file is there.
    let write = |name: &str, text: &str| {
        std::fs::write(s.dir.path().join("repo/src").join(name), text).unwrap();
    };
    let end = Instant::now() + Duration::from_secs(30);
    let named = |want: bool| loop {
        let said = s.get("/api/graph/snapshot?tier=l2").to_string();
        if said.contains("zzq") == want {
            break;
        }
        assert!(Instant::now() < end, "{said}");
        std::thread::sleep(Duration::from_millis(100));
    };
    write(
        "c.ts",
        "import x from './later-zzq';\nexport const y = x;\n",
    );
    named(true);
    write("later-zzq.json", "{}\n");
    named(false);
    let served = everything_served(&s).await;
    assert!(!served.contains("zzq"), "{served}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unreadable_file_is_reported_without_its_place_on_the_server() {
    let dir = tempfile::tempdir().unwrap();
    let place = dir.path().display().to_string();
    std::fs::create_dir_all(dir.path().join("repo/src")).unwrap();
    std::fs::write(
        dir.path().join("repo/src/odd.rs"),
        b"pub fn oddity() {}\n// \xff\n",
    )
    .unwrap();
    let s = start_in(dir, false, &[]);
    let mut c = s.client("?name=ann").await;
    c.send(json!({"type": "command", "text": "explain oddity"}))
        .await;
    let said = c.next("query", |_| true).await.to_string();
    assert!(said.contains("could not read"), "{said}");
    assert!(!said.contains(&place), "{said}");
}
