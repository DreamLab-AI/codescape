//! Agents reported through `:4101`, as a browser sees them: the real binary on
//! loopback, ingest over HTTP, the view over `/ws/events`.

use std::io::{Read, Write};
use std::net::TcpStream;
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

/// The port in the line of the log that says this listener is up.
fn port_in(log: &str, listener: &str) -> Option<u16> {
    let (upto, _) = log.rsplit_once('\n')?;
    let line = upto.lines().find(|l| l.contains(listener))?;
    let (_, port) = line.rsplit_once("127.0.0.1:")?;
    let digits = port.find(|c: char| !c.is_ascii_digit());
    port[..digits.unwrap_or(port.len())].parse().ok()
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
    let log_path = dir.path().join("log");
    let log = std::fs::File::create(&log_path).unwrap();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_codescape-server"));
    cmd.env_clear()
        .env("CODESCAPE_LOG_LEVEL", "debug")
        .stdout(Stdio::from(log.try_clone().unwrap()))
        .stderr(Stdio::from(log))
        .args(["--bind", "127.0.0.1", "--prefer-cuda", "false"])
        // The server takes free ports itself and says which. A port chosen here could go
        // to another test before the server has it, and a dial would then find that one.
        .args(["--port", "0", "--ingest-port", "0"])
        .arg("--data-dir")
        .arg(dir.path().join("data"))
        .arg("--repo")
        .arg(format!("t={}", repo.display()))
        .args(extra);
    if with_token {
        cmd.arg("--ingest-token-file").arg(dir.path().join("token"));
    }
    let mut server = Server {
        child: cmd.spawn().unwrap(),
        port: 0,
        ingest: 0,
        dir,
    };
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        let log = std::fs::read_to_string(&log_path).unwrap();
        let ports = (
            port_in(&log, "main listener up"),
            port_in(&log, "ingest listener up"),
        );
        if let (Some(port), true) = (ports.0, ports.1.is_some() || !with_token) {
            server.port = port;
            server.ingest = ports.1.unwrap_or(0);
            return server;
        }
        let ended = server.child.try_wait().unwrap();
        assert!(ended.is_none(), "server ended with {ended:?}:\n{log}");
        assert!(Instant::now() < end, "server did not start:\n{log}");
        std::thread::sleep(Duration::from_millis(50));
    }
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
        self.next_of(&[kind], want).await
    }

    /// The next message of any of these `kinds` satisfying `want`.
    async fn next_of(&mut self, kinds: &[&str], want: impl Fn(&Value) -> bool) -> Value {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(Ok(Message::Text(t))) = self.0.next().await {
                    let v: Value = serde_json::from_str(&t).unwrap();
                    if kinds.contains(&v["type"].as_str().unwrap()) && want(&v) {
                        return v;
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {kinds:?} message"))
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
    assert_eq!(p["actor_label"], "guest");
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
    let left = bob
        .next("presence", |v| {
            v["actor_label"] == "ann" && v["node_ids"] == json!([])
        })
        .await;
    assert_eq!(left["kind"], "focus");
    assert_eq!(
        people(&bob.next("people", |v| people(v).len() == 1).await),
        [at("bea", None)]
    );
}

/// Everything that anybody was sent, to look for what must not be in it.
#[derive(Default)]
struct Heard(String);

impl Heard {
    async fn all(&mut self, c: &mut Client) {
        while let Ok(Some(Ok(m))) =
            tokio::time::timeout(Duration::from_millis(400), c.0.next()).await
        {
            self.0 += &m.into_text().unwrap_or_default();
        }
    }
}

fn token(n: u32) -> String {
    format!("{n:08x}").repeat(4)
}

/// How a person is listed: name, the server's number, actor id.
type Listed = (String, Option<u64>, u64);

fn listed(v: &Value) -> Vec<Listed> {
    let mut l: Vec<Listed> = v["people"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            // The kind is the server's word, whatever the name says.
            assert_eq!(p["actor_kind"], "human");
            (
                p["actor_label"].as_str().unwrap().to_owned(),
                p["actor_number"].as_u64(),
                p["actor"].as_u64().unwrap(),
            )
        })
        .collect();
    l.sort_by_key(|p| p.1);
    l
}

impl Server {
    /// A page that introduces itself, as the client does.
    async fn page(&self, door: &str, name: &str, token: &str) -> Client {
        let url = format!("ws://127.0.0.1:{}/ws/{door}?hello=1", self.port);
        let mut c = Client(tokio_tungstenite::connect_async(url).await.unwrap().0);
        c.send(json!({"type": "hello", "name": name, "kind": "human", "browser": token}))
            .await;
        c
    }

    async fn xr(&self, name: &str) -> Client {
        let url = format!("ws://127.0.0.1:{}/ws/presence", self.port);
        let mut c = Client(tokio_tungstenite::connect_async(url).await.unwrap().0);
        c.send(json!({"type": "auth", "metadata": {"display_name": name}}))
            .await;
        c
    }
}

fn name_of(you: &Value) -> String {
    you["name"].as_str().unwrap().to_owned()
}

/// What each door makes of a name: an address, a page's first word, a rename, voice, XR.
async fn at_every_door(s: &Server, raw: &str) -> [String; 5] {
    let query: String = raw.bytes().map(|b| format!("%{b:02X}")).collect();
    let mut c = s.client(&format!("?name={query}")).await;
    let by_link = name_of(&c.next("you", |_| true).await);
    drop(c);

    let mut c = s.page("events", raw, &token(1)).await;
    let by_hello = name_of(&c.next("you", |_| true).await);
    drop(c);

    let mut c = s.page("events", "guest", &token(2)).await;
    c.next("you", |_| true).await;
    c.send(json!({"type": "hello", "name": raw, "kind": "human"}))
        .await;
    let by_rename = name_of(&c.next("you", |_| true).await);
    drop(c);

    // Voice says nothing about names: who is there is in the list.
    let mut desk = s.page("events", "desk", &token(3)).await;
    let voice = s.page("voice", raw, &token(4)).await;
    let list = desk
        .next("people", |v| {
            listed(v).len() == 2 && listed(v).iter().any(|p| p.0 == "desk")
        })
        .await;
    let by_voice = listed(&list).into_iter().find(|p| p.0 != "desk").unwrap().0;
    drop((voice, desk));

    let joined = s.xr(raw).await.next("joined", |_| true).await;
    let by_xr = joined["members"][0]["display_name"].as_str().unwrap();
    [by_link, by_hello, by_rename, by_voice, by_xr.to_owned()]
}

/// One rule at every door. What suggests an agent is let in, as a person's name.
#[tokio::test(flavor = "multi_thread")]
async fn every_door_makes_the_same_of_a_name() {
    let s = start(true);
    s.post(event("robo-7b2c", "session_start", "", None));
    for (raw, want) in [
        // Plainly an agent's.
        ("claude-3f9a", "guest"),
        ("Robo 7b2c", "guest"),
        ("\u{3164}\u{17b4}", "guest"),
        // Anything else is a name like another.
        ("my claude-3f9a", "my claude-3f9a"),
        ("Dr. robo-7b2c", "Dr. robo-7b2c"),
        ("claude-3f\u{430}9", "claude-3f\u{430}9"),
        ("A\u{16fe4}n\u{200d}n\u{202e}<b>", "Annb"),
        ("Arnold", "Arnold"),
        ("Amold", "Amold"),
        ("น้ำ", "น้ำ"),
        ("צ׳רלי", "צ׳רלי"),
        ("علی\u{200c}رضا", "علی\u{200c}رضا"),
        ("ジョン・スミス", "ジョン・スミス"),
        ("Seán O’Brien", "Seán O’Brien"),
        ("José", "José"),
    ] {
        let got = at_every_door(&s, raw).await;
        println!("{raw:?}: {got:?}");
        assert_eq!(got, [want; 5], "{raw:?}");
        // Seven connections each; an address may open ten a second.
        tokio::time::sleep(Duration::from_millis(600)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn two_anns_are_two_people_and_a_squatter_costs_ann_a_number_at_most() {
    let s = start(false);
    let mut desk = s.page("events", "desk", &token(9)).await;
    let you = |v: Value| {
        (
            name_of(&v),
            v["number"].as_u64(),
            v["actor"].as_u64().unwrap(),
        )
    };

    // The squatter is first, under Ann's name and some that read like it.
    let mut squatters = vec![];
    for (n, name) in ["Ann.", "\u{410}nn", "Ann"].into_iter().enumerate() {
        let mut c = s.page("events", name, &token(20 + n as u32)).await;
        c.next("you", |_| true).await;
        squatters.push(c);
    }
    let mut ann = s.page("events", "Ann", &token(1)).await;
    let first = you(ann.next("you", |_| true).await);
    assert_eq!((first.0.as_str(), first.1), ("Ann", Some(4)));
    ann.send(json!({"type": "focus", "node_id": 1})).await;
    let p = desk.next("presence", |v| v["actor_label"] == "Ann").await;
    assert_eq!(
        (p["actor"].as_u64(), p["actor_number"].as_u64()),
        (Some(first.2), Some(4))
    );

    // Another window, her voice, and a reload: always the same person.
    let mut window = s.page("events", "whatever", &token(1)).await;
    assert_eq!(you(window.next("you", |_| true).await), first);
    let mut voice = s.page("voice", "whatever", &token(1)).await;
    voice.next("floor", |_| true).await;
    let l = desk.next("people", |v| listed(v).len() == 5).await;
    assert!(listed(&l).contains(&first));
    drop((ann, window, voice));
    desk.next("people", |v| listed(v).len() == 4).await;
    let mut ann = s.page("events", "Ann", &token(1)).await;
    assert_eq!(you(ann.next("you", |_| true).await), first);

    // A new name reaches her voice too, which stays open.
    let mut voice = s.page("voice", "Ann", &token(1)).await;
    voice.next("floor", |_| true).await;
    ann.send(json!({"type": "hello", "name": "Bea", "kind": "human"}))
        .await;
    assert_eq!(
        you(ann.next("you", |_| true).await),
        ("Bea".into(), None, first.2)
    );
    let l = desk
        .next("people", |v| listed(v).iter().any(|p| p.0 == "Bea"))
        .await;
    assert_eq!(listed(&l).len(), 5, "voice is no sixth person");

    // Typing a name, or an old page's address, makes nobody her.
    let mut old = s.client("?name=Bea").await;
    let other = you(old.next("you", |_| true).await);
    assert!(other.1 == Some(2) && other.2 != first.2);
}

/// The token says which browser it is, so it must stay between that browser and the server.
#[tokio::test(flavor = "multi_thread")]
async fn a_browsers_token_is_told_to_nobody_and_written_nowhere() {
    let s = start_in(
        tempfile::tempdir().unwrap(),
        true,
        &["--share-agent-text=true"],
    );
    let secret = "00c0ffee00c0ffee00c0ffee00c0ffee";
    let mut heard = Heard::default();
    let mut bob = s.page("events", "Bob", &token(1)).await;
    let mut ann = s.page("events", "Ann", secret).await;
    let mut voice = s.page("voice", "Ann", secret).await;
    let mut xr = s.xr("Ann").await;
    for m in [
        json!({"type": "focus", "node_id": 1}),
        json!({"type": "hello", "name": "Ann B", "kind": "human", "browser": secret}),
        json!({"type": "hello", "name": "", "kind": "agent", "browser": secret}),
        json!({"type": "command", "text": "what is everyone doing"}),
    ] {
        ann.send(m).await;
    }
    for c in [&mut ann, &mut bob, &mut voice, &mut xr] {
        heard.all(c).await;
    }
    for path in ["/api/health", "/api/graph/snapshot"] {
        heard.0 += &s.get(path).to_string();
    }
    assert!(heard.0.contains("Ann B") && heard.0.contains("joined"));
    assert!(!heard.0.contains(secret), "sent to somebody");
    let dir = s.dir.path().to_owned();
    drop((ann, voice));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut files = 0;
    let mut open = vec![dir];
    while let Some(d) = open.pop() {
        // The server's log is among them.
        for f in std::fs::read_dir(d).unwrap().map(|f| f.unwrap().path()) {
            if f.is_dir() {
                open.push(f);
            } else {
                files += 1;
                let text = String::from_utf8_lossy(&std::fs::read(&f).unwrap()).into_owned();
                assert!(!text.contains(secret), "{}", f.display());
            }
        }
    }
    assert!(files > 3);
    let log = std::fs::read_to_string(s.dir.path().join("log")).unwrap();
    assert!(log.contains("presence joined"), "the log was looked at");
}

/// Whoever says what everybody is doing says of each whether it is an agent.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_says_who_is_an_agent_whatever_they_are_called() {
    let s = start(true);
    s.post(event(
        "claude-3f9a",
        "post_tool_use",
        "Read",
        Some("src/a.rs"),
    ));
    // The ingest listener reports agents, whatever it says they are.
    let mut human = event("robo", "post_tool_use", "Read", Some("src/a.rs"));
    human["kind"] = json!("human");
    s.post(human);
    let mut fake = s.page("events", "my claude-3f9a", &token(1)).await;
    let mut twin = s.page("events", "my claude 3f9a", &token(2)).await;
    twin.next("you", |v| v["number"] == 2).await;
    fake.send(json!({"type": "command", "text": "what is everyone doing"}))
        .await;
    let said = fake.next("query", |_| true).await["answer"]
        .as_str()
        .unwrap()
        .replace(['\u{2068}', '\u{2069}'], "");
    for want in [
        "agent “claude-3f9a” ",
        "agent “robo” ",
        "person “my claude-3f9a” ",
        "2nd person called “my claude 3f9a” ",
    ] {
        assert!(said.contains(want), "{want}: {said}");
    }
}

/// A command answered after its connection closed used to put its owner back on the map.
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_page_does_not_come_back_with_its_last_answer() {
    let s = start(false);
    let mut bob = s.client("?name=bob").await;
    bob.next("you", |_| true).await;
    for i in 0..15 {
        let name = format!("ann{i}x");
        let mut ann = s.client(&format!("?name={name}")).await;
        ann.next("you", |_| true).await;
        ann.send(json!({"type": "command", "text": "focus a"}))
            .await;
        drop(ann);
    }
    tokio::time::sleep(Duration::from_secs(1)).await;
    // Whoever comes now is told where everybody was last seen: replay what bob was sent.
    let mut at_node = std::collections::BTreeSet::new();
    while let Ok(Some(Ok(Message::Text(t)))) =
        tokio::time::timeout(Duration::from_millis(500), bob.0.next()).await
    {
        let v: Value = serde_json::from_str(&t).unwrap();
        if v["type"] == "presence" {
            let who = v["actor_label"].as_str().unwrap().to_owned();
            if v["node_ids"] == json!([]) {
                at_node.remove(&who);
            } else {
                at_node.insert(who);
            }
        }
    }
    assert!(at_node.is_empty(), "{at_node:?}");
}

/// A browser that missed events may have missed somebody leaving.
#[tokio::test(flavor = "multi_thread")]
async fn a_browser_that_fell_behind_is_told_again_who_is_here() {
    let s = start(false);
    let mut bob = s.client("?name=bob").await;
    bob.next("you", |_| true).await;
    // Little room on the way, so that not reading is felt by the server soon.
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(4096).unwrap();
    let tcp = socket
        .connect(([127, 0, 0, 1], s.port).into())
        .await
        .unwrap();
    let url = format!("ws://127.0.0.1:{}/ws/events?name=ann", s.port);
    let tcp = tokio_tungstenite::MaybeTlsStream::Plain(tcp);
    let (ws, _) = tokio_tungstenite::client_async(url, tcp).await.unwrap();
    let mut ann = Client(ws);
    ann.next("people", |v| people(v).len() == 2).await;
    for i in 0..30_000 {
        bob.send(json!({"type": "focus", "node_id": 1 + i % 2}))
            .await;
        if i % 100 == 0 {
            while let Ok(Some(_)) =
                tokio::time::timeout(Duration::from_millis(1), bob.0.next()).await
            {}
        }
    }
    ann.next("lag", |_| true).await;
    // Nobody came or went, so only the lag can be the reason.
    let again = ann.next("people", |_| true).await;
    assert_eq!(people(&again).len(), 2);
}

/// Reconnecting costs one address its turn, and a list of people is not sent for each.
#[tokio::test(flavor = "multi_thread")]
async fn a_flood_of_connections_is_bounded_and_told_in_a_few_messages() {
    let s = start(false);
    let mut bob = s.client("?name=bob").await;
    bob.next("you", |_| true).await;
    let began = Instant::now();
    let mut refused = 0;
    for i in 0..150 {
        let url = format!("ws://127.0.0.1:{}/ws/events?name=n{i}n", s.port);
        refused += u32::from(tokio_tungstenite::connect_async(url).await.is_err());
    }
    let took = began.elapsed();
    let most = 60 + 10 * (took.as_secs() as u32 + 1);
    assert!(150 - refused <= most, "{refused} refused in {took:?}");
    let mut lists = 0;
    let mut last = json!(null);
    while let Ok(Some(Ok(Message::Text(t)))) =
        tokio::time::timeout(Duration::from_millis(700), bob.0.next()).await
    {
        let v: Value = serde_json::from_str(&t).unwrap();
        if v["type"] == "people" {
            lists += 1;
            last = v;
        }
    }
    let most = 3 + began.elapsed().as_millis() / 300;
    assert!(lists <= most, "{lists} lists in {took:?}");
    assert_eq!(people(&last).len(), 1, "the last word is right");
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
        // No agent has been here yet, but this is plainly made like one's name.
        ("claude-12ab", "Ann B", true),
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
async fn one_connection_may_take_only_so_many_names() {
    let s = start(false);
    let mut c = s.client("?name=n0").await;
    c.next("you", |_| true).await;
    for i in 1..=4 {
        let name = format!("n{i}");
        c.send(json!({"type": "hello", "name": name, "kind": "human"}))
            .await;
        assert_eq!(c.next("you", |_| true).await["name"], name.as_str());
    }
    c.send(json!({"type": "hello", "name": "n5", "kind": "human"}))
        .await;
    c.next("error", |_| true).await;
    assert_eq!(c.next("you", |_| true).await["name"], "n4");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_voice_name_is_cleaned_before_it_is_judged() {
    let s = start(false);
    // Cleaned, this is made like an agent's name; as sent, it is not.
    let url = format!("ws://127.0.0.1:{}/ws/voice?name=claude-12ab%3C", s.port);
    assert!(tokio_tungstenite::connect_async(url).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_xr_member_is_listed_while_connected() {
    let s = start(false);
    let mut desk = s.client("?name=ann").await;
    desk.next("people", |v| people(v).len() == 1).await;
    let url = format!("ws://127.0.0.1:{}/ws/presence", s.port);
    let (mut xr, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let key = "a".repeat(64);
    let auth = json!({"type": "auth", "did": format!("did:nostr:{key}")});
    xr.send(Message::Text(auth.to_string())).await.unwrap();
    desk.next("people", |v| people(v).iter().any(|p| p.0 == key))
        .await;
    drop(xr);
    desk.next("people", |v| people(v).len() == 1).await;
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
    let agents = s.get("/api/agents");
    for a in agents["agents"].as_array().unwrap() {
        out.push(s.get(&format!("/api/agents/{}", a["id"])).to_string());
    }
    out.push(agents.to_string());
    let mut c = s.client("?name=ann").await;
    out.push(c.roster().await.to_string());
    for text in [
        "what is claude doing",
        "what did claude do",
        "rewind five minutes",
    ] {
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

/// The list, the path and the answer come from one record, for an agent that is here and
/// for one that has gone, to a browser that was not there to see it.
#[tokio::test(flavor = "multi_thread")]
async fn what_an_agent_did_is_there_after_it_has_gone() {
    let s = start(true);
    let prompt = json!({"actor": "claude-aaaa", "kind": "agent", "event": "user_prompt",
                        "text": "a secret plan"});
    s.post(prompt);
    for (tool, path) in [
        ("Read", "src/a.rs"),
        ("Read", "src/b.rs"),
        ("Edit", "src/b.rs"),
        ("Read", "src/acme.key"),
        ("Read", "src/a.rs"),
    ] {
        s.post(event("claude-aaaa", "post_tool_use", tool, Some(path)));
    }
    let list = s.get("/api/agents")["agents"].clone();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["here"], true);
    let one = format!("/api/agents/{}", list[0]["id"]);
    s.post(event("claude-aaaa", "leave", "", None));
    let w = s.get(&one);
    let nodes = s.get("/api/graph/snapshot?tier=l1")["nodes"].clone();
    let node = |path: &str| {
        let all = nodes.as_array().unwrap().iter();
        all.clone().find(|n| n["path"] == path).unwrap()["id"].clone()
    };
    assert_eq!(
        w["files"],
        json!([{"path": "src/a.rs", "node": node("src/a.rs")},
               {"path": "src/b.rs", "node": node("src/b.rs")}])
    );
    let steps = w["steps"].as_array().unwrap().iter();
    let steps: Vec<Value> = steps.map(|x| json!([x["file"], x["changed"]])).collect();
    assert_eq!(
        json!(steps),
        json!([[0, false], [1, false], [1, true], [0, false]])
    );
    let said = (&w["changed"], &w["read"], &w["unmapped"], &w["here"]);
    assert_eq!(said, (&json!(1), &json!(1), &json!(1), &json!(false)));
    assert!(!w.to_string().contains("secret") && !w.to_string().contains("acme"));

    let mut late = s.client("?name=ann").await;
    assert!(labels(&late.roster().await).is_empty());
    late.send(json!({"type": "command", "text": "what did claude do"}))
        .await;
    let said = late.next("query", |_| true).await;
    assert_eq!(said["actors"], json!([list[0]["id"]]));
    let said = said["answer"].as_str().unwrap();
    assert!(said.contains("changed 1 file and read 1 other"), "{said}");
    assert!(said.contains("and has gone"), "{said}");
    let request = "GET /api/agents/4000000 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    assert_eq!(http(s.port, request.into()).0, 404);
}

/// BASELINE I16. Somebody who comes later reads no name of a file that was deleted or
/// renamed since, whichever agent touched it: by neither route, and in no answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_visitor_reads_no_name_that_has_left_the_map() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("repo/src");
    std::fs::create_dir_all(src.join("dirzzq")).unwrap();
    let write = |name: &str| std::fs::write(src.join(name), "pub fn it() {}\n").unwrap();
    for name in ["dirzzq/deleted.rs", "beforezzq.rs", "nearyyq.rs"] {
        write(name);
    }
    let s = start_in(dir, true, &[]);
    let now = Instant::now();
    let unix = || {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        t.unwrap().as_millis() as u64
    };
    let touch = |who: &str, tool: &str, path: &str, ago_ms: u64| {
        let mut e = event(who, "post_tool_use", tool, Some(path));
        e["ts_ms"] = json!(unix() - ago_ms);
        if let Some((session, _)) = who.split_once('/') {
            e["parent"] = json!(session);
        }
        assert_eq!(s.post(e)["nodes"], 1, "{who} {path}");
    };
    const SILENT: u64 = 11 * 60_000;
    let agents = [
        ("claude-left", 0),
        ("claude-left/Explore-1", 0),
        ("claude-silent", SILENT),
        ("claude-busy", 0),
    ];
    for (who, ago) in agents {
        touch(who, "Read", "src/dirzzq/deleted.rs", ago);
        touch(who, "Edit", "src/dirzzq/deleted.rs", ago);
        touch(who, "Read", "src/beforezzq.rs", ago);
        touch(who, "Read", "src/a.rs", ago);
    }
    // More than the events that everybody is sent of an agent that is here.
    for _ in 0..15 {
        touch("claude-busy", "Read", "src/b.rs", 0);
    }
    s.post(event("claude-left", "leave", "", None));

    let ids: Vec<(String, u64)> = {
        // The subagent is listed under its session only.
        let list = s.get("/api/agents")["agents"].clone();
        let mut all: Vec<Value> = list.as_array().unwrap().clone();
        for a in list.as_array().unwrap() {
            let w = s.get(&format!("/api/agents/{}", a["id"]));
            all.extend(w["subagents"].as_array().unwrap().iter().cloned());
        }
        let known = |a: &Value| {
            (
                a["label"].as_str().unwrap().into(),
                a["id"].as_u64().unwrap(),
            )
        };
        all.iter().map(known).collect()
    };
    assert_eq!(ids.len(), agents.len(), "{ids:?}");
    // For each agent, what its own route says and what the question is answered.
    let ask = |who: String| {
        let s = &s;
        async move {
            let mut late = s.client("?name=ann").await;
            late.roster().await;
            let text = format!("what did {} do", who.replace(['-', '/'], " "));
            late.send(json!({"type": "command", "text": text})).await;
            let said = late.next("query", |_| true).await;
            said["answer"].as_str().unwrap().to_owned()
        }
    };
    let route = |id: u64| s.get(&format!("/api/agents/{id}"));
    for (who, id) in &ids {
        assert!(route(*id).to_string().contains("dirzzq/deleted.rs"));
        // The busy one's answer is of the file it reads all the time.
        let said = ask(who.clone()).await;
        assert!(said.contains("zzq") || who == "claude-busy", "{said}");
    }

    let src = s.dir.path().join("repo/src");
    let wait = |want: &dyn Fn(&str) -> bool| loop {
        let map = s.get("/api/graph/snapshot?tier=l2").to_string();
        if want(&map) {
            break;
        }
        assert!(now.elapsed() < Duration::from_secs(90), "{map}");
        std::thread::sleep(Duration::from_millis(100));
    };
    std::fs::remove_dir_all(src.join("dirzzq")).unwrap();
    std::fs::rename(src.join("beforezzq.rs"), src.join("after.rs")).unwrap();
    wait(&|map| !map.contains("zzq") && map.contains("src/after.rs"));
    // Every place that names one of them, so that a fault shows all it opens.
    let mut named = vec![];
    let mut look = |door: String, text: &str| {
        for name in ["zzq", "after.rs"] {
            if text.contains(name) {
                named.push(format!("{door}: {name}"));
            }
        }
    };
    look("the list".into(), &s.get("/api/agents").to_string());
    let mut answers = vec![];
    for (who, id) in &ids {
        answers.push((who, route(*id), ask(who.clone()).await));
    }
    for (who, w, said) in &answers {
        look(format!("the route of {who}"), &w.to_string());
        look(format!("the answer about {who}"), said);
    }
    assert!(named.is_empty(), "{named:#?}");
    // They are counted, with when it was and what was done.
    for (who, w, said) in &answers {
        assert_eq!((&w["gone"], &w["changed"]), (&json!(2), &json!(1)), "{who}");
        let steps = w["steps"].as_array().unwrap();
        assert_eq!(steps.iter().filter(|x| x["file"].is_null()).count(), 3);
        assert_eq!(w["files"][0]["path"], "src/a.rs");
        assert!(
            said.contains("2 of them are no longer on the map"),
            "{said}"
        );
    }
    let served = everything_served(&s).await;
    assert!(!served.contains("zzq"), "{served}");

    // The last events of an agent that is here are sent to everybody as they were
    // before there was a history. No answer names the file once it has gone.
    touch("claude-near", "Read", "src/nearyyq.rs", 0);
    let doing = |who: &'static str| {
        let s = &s;
        async move {
            let mut c = s.client("?name=bob").await;
            c.roster().await;
            let text = format!("what is {who} doing");
            c.send(json!({"type": "command", "text": text})).await;
            c.next("query", |_| true).await.to_string()
        }
    };
    let said = doing("claude near").await;
    assert!(said.contains("read src/nearyyq.rs"), "{said}");
    std::fs::remove_file(src.join("nearyyq.rs")).unwrap();
    wait(&|map| !map.contains("yyq"));
    let mut late = s.client("?name=bob").await;
    assert!(late.roster().await.to_string().contains("src/nearyyq.rs"));
    for who in ["claude near", "everyone"] {
        let said = doing(who).await;
        assert!(!said.contains("yyq"), "{said}");
        assert!(
            said.contains("read a file that is no longer on the map"),
            "{said}"
        );
    }
    assert!(!ask("claude-near".into()).await.contains("yyq"));
    let list = s.get("/api/agents")["agents"].clone();
    let near = list
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["label"] == "claude-near");
    let near = route(near.unwrap()["id"].as_u64().unwrap()).to_string();
    assert!(!near.contains("yyq"), "{near}");

    // A file that comes back may be named again.
    std::fs::create_dir_all(src.join("dirzzq")).unwrap();
    std::fs::write(src.join("dirzzq/deleted.rs"), "pub fn it() {}\n").unwrap();
    wait(&|map| map.contains("dirzzq/deleted.rs"));
    for (who, id) in &ids {
        let w = route(*id);
        assert_eq!(w["files"][0]["path"], "src/dirzzq/deleted.rs", "{who}");
        assert_eq!(w["gone"], 1);
    }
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

#[tokio::test(flavor = "multi_thread")]
async fn one_xr_key_is_one_person() {
    let s = start(false);
    let mut desk = s.client("?name=desk").await;
    desk.next("people", |v| people(v).len() == 1).await;
    let key = "b".repeat(64);
    let url = format!("ws://127.0.0.1:{}/ws/presence", s.port);
    let mut open = Vec::new();
    // In two rooms, since one room takes one avatar of a key.
    for room in ["aaaaaaaaaaaa", "bbbbbbbbbbbb"] {
        let auth = json!({"type": "auth", "did": format!("did:nostr:{key}"),
            "room_id": format!("urn:visionclaw:room:sha256-12-{room}")});
        let (mut xr, _) = tokio_tungstenite::connect_async(url.clone()).await.unwrap();
        xr.send(Message::Text(auth.to_string())).await.unwrap();
        while let Some(Ok(m)) = xr.next().await {
            if m.to_text().is_ok_and(|t| t.contains("\"joined\"")) {
                break;
            }
        }
        open.push(xr);
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut late = s.client("?name=late").await;
    let list = late.next("people", |_| true).await;
    assert_eq!(people(&list).iter().filter(|p| p.0 == key).count(), 1);
    assert_eq!(people(&list).len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn everyone_starts_with_the_latest_and_leaves_out_who_has_gone() {
    let s = start(true);
    let gone = s.page("events", "passerby", &token(2)).await;
    drop(gone);
    s.post(event("earlier", "post_tool_use", "Read", Some("src/a.rs")));
    tokio::time::sleep(Duration::from_millis(50)).await;
    let mut desk = s.page("events", "desk", &token(1)).await;
    desk.next("you", |_| true).await;
    desk.send(json!({"type": "focus", "node_id": 1})).await;
    desk.next("presence", |v| v["actor_label"] == "desk").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    s.post(event("later", "post_tool_use", "Read", Some("src/a.rs")));
    tokio::time::sleep(Duration::from_millis(200)).await;
    desk.send(json!({"type": "command", "text": "what is everyone doing"}))
        .await;
    let said = desk.next("query", |_| true).await["answer"].to_string();
    assert!(!said.contains("passerby"), "{said}");
    let at = |n: &str| said.find(n).unwrap_or_else(|| panic!("{n}: {said}"));
    assert!(
        at("later") < at("desk") && at("desk") < at("earlier"),
        "{said}"
    );
}

/// Browsers keep the past by actor id, so within a run no id changes hands, and
/// another run says that it is one.
#[tokio::test(flavor = "multi_thread")]
async fn nobody_gets_the_id_of_somebody_who_was_here_before() {
    let s = start(false);
    let id = |v: Value| v["actor"].as_u64().unwrap();
    let mut seen = std::collections::HashSet::new();
    for n in 0..6 {
        // By turns without a token, with one, and as an older page with its key.
        let mut c = match n % 3 {
            0 => s.client("?name=Eve").await,
            1 => s.page("events", "Fred", &token(n)).await,
            _ => {
                s.client(&format!("?name=Old&session=0123456789abcdef{n}"))
                    .await
            }
        };
        assert!(seen.insert(id(c.next("you", |_| true).await)));
        drop(c);
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let boot = |v: Value| v["boot"].as_str().unwrap().to_owned();
    let first = boot(s.client("").await.next("hello", |_| true).await);
    assert_eq!(
        boot(s.client("").await.next("hello", |_| true).await),
        first
    );
    let again = start_in(tempfile::tempdir().unwrap(), false, &[]);
    let other = boot(again.client("").await.next("hello", |_| true).await);
    assert!(first.len() == 16 && first != other);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_means_the_agent_before_a_person_and_several_are_listed() {
    let s = start(true);
    let mut fake = s.page("events", "my claude", &token(1)).await;
    fake.next("you", |_| true).await;
    s.post(event(
        "claude-3f9a",
        "post_tool_use",
        "Read",
        Some("src/a.rs"),
    ));
    let agent = fake
        .next("presence", |v| v["actor_label"] == "claude-3f9a")
        .await["actor"]
        .clone();
    let mut ids = vec![];
    let mut anns = vec![];
    for n in 2..4 {
        let mut c = s.page("events", "Ann", &token(n)).await;
        ids.push(c.next("you", |_| true).await["actor"].clone());
        anns.push(c);
    }
    let mut ask = async |text: &str| {
        fake.send(json!({"type": "command", "text": text})).await;
        let q = fake.next("query", |_| true).await;
        let said = q["answer"].as_str().unwrap();
        (
            said.replace(['\u{2068}', '\u{2069}'], ""),
            q["actors"].clone(),
        )
    };
    assert_eq!(
        ask("follow claude").await,
        ("Following agent “claude-3f9a”.".into(), json!([agent]))
    );
    assert!(ask("what is claude doing").await.0.starts_with("agent “"));
    for text in ["follow Ann", "what is Ann doing"] {
        let (said, actors) = ask(text).await;
        assert!(
            said.contains("any of 2: person “Ann”; 2nd person called “Ann”."),
            "{said}"
        );
        assert_eq!(actors, json!(ids));
    }
    assert_eq!(
        ask("Follow Ann two").await,
        ("Following 2nd person called “Ann”.".into(), json!([ids[1]]))
    );
    assert_eq!(ask("follow Ann 1").await.1, json!([ids[0]]));
    assert_eq!(
        ask("what is Ann 2 doing").await.0,
        "2nd person called “Ann” has been quiet."
    );
    let (said, actors) = ask("follow zebedee").await;
    assert!(said.starts_with("Nobody here is called zebedee") && actors.is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn coming_in_is_no_activity() {
    let s = start(true);
    s.post(event("robo", "post_tool_use", "Read", Some("src/a.rs")));
    tokio::time::sleep(Duration::from_millis(20)).await;
    let mut idle = vec![];
    for n in 1..7 {
        let mut c = s.page("events", &format!("idle {n}x"), &token(n)).await;
        c.next("you", |_| true).await;
        // What a page says when it has nothing selected.
        c.send(json!({"type": "focus", "node_id": 0})).await;
        idle.push(c);
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    idle[0]
        .send(json!({"type": "command", "text": "what is everyone doing"}))
        .await;
    let said = idle[0].next("query", |_| true).await["answer"].to_string();
    assert!(said.starts_with("\"agent “"), "{said}");
    assert!(said.contains("has been quiet") && said.contains("and 2 more"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_that_says_it_will_introduce_itself_gets_nothing_until_it_does() {
    let s = start(false);
    let open = async |first: Option<Value>| {
        let url = format!("ws://127.0.0.1:{}/ws/events?hello=1", s.port);
        let mut c = Client(tokio_tungstenite::connect_async(url).await.unwrap().0);
        if let Some(m) = first {
            c.send(m).await;
        }
        let since = Instant::now();
        loop {
            match tokio::time::timeout(Duration::from_secs(20), c.0.next())
                .await
                .expect("closed in time")
            {
                Some(Ok(Message::Text(t))) => panic!("told a stranger {t}"),
                Some(Ok(Message::Close(_)) | Err(_)) | None => return since.elapsed(),
                Some(Ok(_)) => {}
            }
        }
    };
    assert!(open(None).await > Duration::from_secs(5));
    let command = json!({"type": "command", "text": "help"});
    assert!(open(Some(command)).await < Duration::from_secs(5));
}

/// An older page sends no token, but its sockets share a random key.
#[tokio::test(flavor = "multi_thread")]
async fn an_older_page_and_its_voice_are_one_person() {
    let s = start(false);
    let key = "session=0123456789abcdef0123";
    let mut page = s.client(&format!("?name=Old&{key}")).await;
    let url = format!("ws://127.0.0.1:{}/ws/voice?name=Old&{key}", s.port);
    let mut voice = Client(tokio_tungstenite::connect_async(url).await.unwrap().0);
    voice.next("floor", |_| true).await;
    let mut late = s.client("?name=late").await;
    let l = listed(&late.next("people", |_| true).await);
    assert_eq!(l.len(), 2, "{l:?}");
    page.send(json!({"type": "focus", "node_id": 0})).await;
}

/// A question to a slow model holds up no command that needs none.
#[tokio::test(flavor = "multi_thread")]
async fn a_plain_command_goes_beside_a_question_to_the_model() {
    // Takes the question and never answers.
    let model = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", model.local_addr().unwrap());
    let s = start_in(
        tempfile::tempdir().unwrap(),
        true,
        &["--loom-url", &url, "--loom-model", "x"],
    );
    s.post(event(
        "claude-3f9a",
        "post_tool_use",
        "Read",
        Some("src/a.rs"),
    ));
    let mut c = s.page("events", "claude", &token(1)).await;
    c.next("you", |_| true).await;
    let question = json!({"type": "command", "text": "why is the sky so blue today"});
    c.send(question.clone()).await;
    let asked = tokio::time::timeout(Duration::from_secs(10), model.accept()).await;
    let _open = asked.expect("the model was asked").unwrap();
    for text in ["follow claude-3f9a", "focus a.rs", "stop following"] {
        c.send(json!({"type": "command", "text": text})).await;
        let v = c.next_of(&["query", "error"], |_| true).await;
        assert_eq!(
            (v["type"].as_str(), v["asked"].as_str()),
            (Some("query"), Some(text))
        );
    }
    // A person called like the agent's short name does not take it, and gives way to nobody.
    c.send(json!({"type": "command", "text": "follow claude"}))
        .await;
    let v = c.next("query", |_| true).await;
    assert_eq!(v["actors"].as_array().unwrap().len(), 2, "{v}");
    c.send(question).await;
    let e = c.next_of(&["query", "error"], |_| true).await;
    assert!(e["message"].as_str().unwrap().starts_with("busy"), "{e}");
}

/// One page may ask as fast as anybody types, and is then held to a pace; others are not.
#[tokio::test(flavor = "multi_thread")]
async fn one_connection_asks_at_a_pace() {
    let s = start(true);
    let mut c = s.client("?name=ann").await;
    c.roster().await;
    let help = || json!({"type": "command", "text": "help"});
    let mut refused = 0;
    for k in 0..60 {
        c.send(help()).await;
        let v = c.next_of(&["query", "error"], |_| true).await;
        if v["type"] == "error" {
            assert!(v["message"].as_str().unwrap().starts_with("busy"), "{v}");
            assert!(k >= 20, "refused after {k}");
            refused += 1;
        }
    }
    assert!(refused > 0);
    // What only changes the view asks for no work, and is carried out all the same.
    for k in 0..30 {
        let text = ["zoom in", "show only rust", "hide tests", "back"][k % 4];
        c.send(json!({"type": "command", "text": text})).await;
        let v = c.next_of(&["query", "error"], |_| true).await;
        assert_eq!(v["asked"], text, "{v}");
    }
    let mut other = s.client("?name=bob").await;
    other.roster().await;
    other.send(help()).await;
    let v = other.next_of(&["query", "error"], |_| true).await;
    assert_eq!(v["type"], "query", "{v}");
    tokio::time::sleep(Duration::from_millis(1100)).await;
    c.send(help()).await;
    let v = c.next_of(&["query", "error"], |_| true).await;
    assert_eq!(v["type"], "query", "{v}");
}

/// Whoever sets the key list must not believe that it keeps anybody out.
#[test]
fn a_key_list_is_said_to_have_no_effect() {
    let said = |s: &Server| {
        let log = std::fs::read_to_string(s.dir.path().join("log")).unwrap();
        log.matches("CODESCAPE_PUBKEY_ALLOWLIST is set and has no effect")
            .count()
    };
    let s = start_in(
        tempfile::tempdir().unwrap(),
        false,
        &["--pubkey-allowlist", "keys"],
    );
    assert_eq!(said(&s), 1);
    assert_eq!(said(&s.restart(&[])), 0);
}
