//! `codescape-hook [--config <file>]`: read one Claude Code hook event on
//! stdin, report it to Codescape, exit 0.
//!
//! The agent waits for hooks, so this never prints, never fails, never retries
//! and gives up after [`DEADLINE`] whatever it is doing.

#![forbid(unsafe_code)]

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use codescape_hook::{report, Config, Report};

/// Longest the whole run may take.
const DEADLINE: Duration = Duration::from_millis(900);
/// Each of connect, write and read.
const IO_TIMEOUT: Duration = Duration::from_millis(300);
/// Largest hook input read; tool output can be large and is skipped, not kept.
const MAX_INPUT: u64 = 32 << 20;

fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    let (done, wait) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        run();
        let _ = done.send(());
    });
    // Finished, panicked (sender dropped) or out of time: the same exit.
    let _ = wait.recv_timeout(DEADLINE);
    std::process::exit(0);
}

fn run() -> Option<()> {
    let config = Config::load(&config_path()?, std::env::var_os("HOME").map(PathBuf::from))?;
    let mut input = Vec::new();
    std::io::stdin()
        .take(MAX_INPUT)
        .read_to_end(&mut input)
        .ok()?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let report = report(&config, &input, u64::try_from(now).ok()?)?;
    send(&config, &report)
}

fn config_path() -> Option<PathBuf> {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_some_and(|a| a == "--config") {
        return args.next().map(PathBuf::from);
    }
    if let Some(p) = std::env::var_os("CODESCAPE_HOOK_CONFIG") {
        return Some(p.into());
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".config")))?;
    Some(base.join("codescape-hook/config.json"))
}

/// One plain-HTTP POST. Redirects and proxies are not followed, so the token
/// only ever goes to the configured address.
fn send(config: &Config, report: &Report) -> Option<()> {
    let token = config.token()?;
    let body = serde_json::to_vec(report).ok()?;
    let addr = config.authority.to_socket_addrs().ok()?.next()?;
    let mut stream = TcpStream::connect_timeout(&addr, IO_TIMEOUT).ok()?;
    stream.set_write_timeout(Some(IO_TIMEOUT)).ok()?;
    stream.set_read_timeout(Some(IO_TIMEOUT)).ok()?;
    let mut request = format!(
        "POST /ingest/v1/activity HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        config.authority,
        body.len()
    )
    .into_bytes();
    request.extend_from_slice(&body);
    stream.write_all(&request).ok()?;
    // Wait for the status line so the server has the event before we close.
    let _ = stream.read(&mut [0u8; 64]);
    Some(())
}
