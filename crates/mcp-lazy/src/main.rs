//! `mcp-lazy --name <name> -- <command> [args…]`: declared in place of a stdio
//! MCP server, it answers the client's handshake and discovery from what the
//! server said last time, and starts `<command>` on the first tool call
//! (`proxy.rs`). What it records is kept next to the executable, in
//! `lazy-cache/`.

mod job;
mod proxy;

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitCode, Stdio};
use std::sync::mpsc::{channel, Sender};
use std::time::{Duration, Instant, UNIX_EPOCH};

use proxy::{Action, Cache, Proxy, FORMAT};

/// A server whose input closed gets this long to leave before it is killed.
const LEAVE_WAIT: Duration = Duration::from_millis(1_500);

enum Event {
    Client(Vec<u8>),
    ClientGone,
    Server(Vec<u8>),
    ServerGone,
}

struct Args {
    name: String,
    cache_dir: Option<PathBuf>,
    command: Vec<String>,
}

fn parse_args(mut args: impl Iterator<Item = String>) -> Result<Args, String> {
    let mut name = String::from("server");
    let mut cache_dir = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--name" => name = args.next().ok_or("--name: no value")?,
            "--cache-dir" => cache_dir = Some(PathBuf::from(args.next().ok_or("--cache-dir: no value")?)),
            "--" => {
                let command: Vec<String> = args.collect();
                if command.is_empty() {
                    return Err("no command after --".into());
                }
                return Ok(Args { name, cache_dir, command });
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Err("usage: mcp-lazy [--name <name>] [--cache-dir <dir>] -- <command> [args…]".into())
}

/// FNV-1a: the cache file's name, from the command it stands in for.
fn hash(parts: &[String]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for byte in part.bytes().chain([0]) {
            h ^= u64::from(byte);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    h
}

/// The size and date of every file the command names: an updated server is recorded again.
fn stamp(command: &[String]) -> String {
    command
        .iter()
        .filter_map(|part| {
            let meta = std::fs::metadata(part).ok().filter(|m| m.is_file())?;
            let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
            Some(format!("{}:{}", meta.len(), modified.as_millis()))
        })
        .collect::<Vec<_>>()
        .join(",")
}

fn cache_path(args: &Args) -> Option<PathBuf> {
    let dir = match &args.cache_dir {
        Some(dir) => dir.clone(),
        None => std::env::current_exe().ok()?.parent()?.join("lazy-cache"),
    };
    let name: String = args
        .name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    Some(dir.join(format!("{name}-{:016x}.json", hash(&args.command))))
}

fn load(path: &Path, stamp: &str) -> Option<Cache> {
    let cache: Cache = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    (cache.format == FORMAT && cache.stamp == stamp).then_some(cache)
}

/// Written whole then renamed: another session's stand-in never reads half a file.
fn save(path: &Path, cache: &Cache) {
    let Some(dir) = path.parent() else { return };
    let _ = std::fs::create_dir_all(dir);
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let Ok(bytes) = serde_json::to_vec(cache) else { return };
    if let Err(e) = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, path)) {
        // Without its cache the server starts with every session: worth a line.
        eprintln!("mcp-lazy: {} not written: {e}", path.display());
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Sends each line of `from`, then `gone` at its end.
fn pump(from: impl Read + Send + 'static, tx: Sender<Event>, wrap: fn(Vec<u8>) -> Event, gone: Event) {
    std::thread::spawn(move || {
        let mut reader = BufReader::with_capacity(64 * 1024, from);
        loop {
            let mut buf = Vec::new();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if buf.iter().all(u8::is_ascii_whitespace) {
                        continue;
                    }
                    if buf.last() != Some(&b'\n') {
                        buf.push(b'\n');
                    }
                    if tx.send(wrap(buf)).is_err() {
                        return;
                    }
                }
            }
        }
        let _ = tx.send(gone);
    });
}

struct Server {
    child: Child,
    stdin: Option<ChildStdin>,
}

fn spawn(command: &[String], tx: &Sender<Event>) -> std::io::Result<Server> {
    // From here on, what this process starts dies with it, however it ends.
    job::bind_self();
    let mut child = Command::new(&command[0])
        .args(&command[1..])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let stdin = child.stdin.take();
    if let Some(stdout) = child.stdout.take() {
        pump(stdout, tx.clone(), Event::Server, Event::ServerGone);
    }
    Ok(Server { child, stdin })
}

/// The client left: the server's input closes, and it gets `LEAVE_WAIT` to follow.
fn leave(server: Option<Server>) {
    let Some(mut server) = server else { return };
    drop(server.stdin.take());
    let until = Instant::now() + LEAVE_WAIT;
    while Instant::now() < until {
        if matches!(server.child.try_wait(), Ok(Some(_)) | Err(_)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let _ = server.child.kill();
}

/// `MCP_LAZY_TRACE=<file>`: the start of each client line, to see what starts a server.
fn trace(name: &str, raw: &[u8]) {
    let Some(path) = std::env::var_os("MCP_LAZY_TRACE") else { return };
    let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) else { return };
    let head = String::from_utf8_lossy(&raw[..raw.len().min(300)]);
    let _ = writeln!(file, "{name} {}", head.trim_end());
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(args) => args,
        Err(e) => {
            eprintln!("mcp-lazy: {e}");
            return ExitCode::from(2);
        }
    };
    let stamp = stamp(&args.command);
    let path = cache_path(&args);
    let cache = path.as_deref().and_then(|p| load(p, &stamp));
    let mut proxy = Proxy::new(cache, stamp);

    let (tx, rx) = channel();
    pump(std::io::stdin(), tx.clone(), Event::Client, Event::ClientGone);
    let mut stdout = std::io::stdout().lock();
    let mut server: Option<Server> = None;

    for event in rx {
        let actions = match event {
            Event::Client(raw) => {
                trace(&args.name, &raw);
                proxy.on_client(&raw)
            }
            Event::Server(raw) => proxy.on_server(&raw),
            Event::ClientGone => break,
            Event::ServerGone => {
                // The client sees the server gone, as it would without a stand-in.
                let code = server.and_then(|mut s| s.child.wait().ok()).and_then(|s| s.code());
                return ExitCode::from(u8::try_from(code.unwrap_or(1)).unwrap_or(1));
            }
        };
        for action in actions {
            match action {
                Action::Spawn => match spawn(&args.command, &tx) {
                    Ok(started) => {
                        eprintln!("mcp-lazy: {} started", args.name);
                        server = Some(started);
                    }
                    Err(e) => {
                        eprintln!("mcp-lazy: {} failed to start ({}): {e}", args.name, args.command[0]);
                        return ExitCode::from(1);
                    }
                },
                Action::ToClient(raw) => {
                    if stdout.write_all(&raw).and_then(|()| stdout.flush()).is_err() {
                        leave(server);
                        return ExitCode::SUCCESS;
                    }
                }
                Action::ToServer(raw) => {
                    // A write that fails means the server is going: its end follows.
                    if let Some(stdin) = server.as_mut().and_then(|s| s.stdin.as_mut()) {
                        let _ = stdin.write_all(&raw).and_then(|()| stdin.flush());
                    }
                }
                Action::Save(cache) => {
                    if let Some(path) = &path {
                        save(path, &cache);
                    }
                }
                Action::Exit(code) => {
                    eprintln!("mcp-lazy: {} refused its handshake", args.name);
                    leave(server);
                    return ExitCode::from(u8::try_from(code).unwrap_or(1));
                }
            }
        }
    }
    leave(server);
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Result<Args, String> {
        parse_args(list.iter().map(|s| s.to_string()))
    }

    #[test]
    fn reads_the_command_after_the_dashes() {
        let a = args(&["--name", "playwright", "--", "node", "cli.js", "--headless"]).unwrap();
        assert_eq!(a.name, "playwright");
        assert_eq!(a.command, ["node", "cli.js", "--headless"]);
        assert!(args(&["--name", "x"]).is_err());
        assert!(args(&["--"]).is_err());
    }

    /// Two servers, or one server with other arguments, never share a cache file.
    #[test]
    fn one_cache_file_per_command() {
        let a = args(&["--cache-dir", "c", "--name", "a b", "--", "node", "x.js"]).unwrap();
        let b = args(&["--cache-dir", "c", "--name", "a b", "--", "node", "x.js", "--headless"]).unwrap();
        let (pa, pb) = (cache_path(&a).unwrap(), cache_path(&b).unwrap());
        assert_ne!(pa, pb);
        assert!(pa.file_name().unwrap().to_string_lossy().starts_with("a_b-"));
        // `["ab", "c"]` and `["a", "bc"]` differ.
        assert_ne!(hash(&["ab".into(), "c".into()]), hash(&["a".into(), "bc".into()]));
    }

    /// A cache recorded for other files of the server is not read.
    #[test]
    fn an_updated_server_is_recorded_again() {
        let dir = std::env::temp_dir().join(format!("mcp-lazy-test-{}", std::process::id()));
        let path = dir.join("s.json");
        let cache = Cache { format: FORMAT, stamp: "1:1".into(), ..Cache::default() };
        save(&path, &cache);
        assert_eq!(load(&path, "1:1"), Some(cache));
        assert_eq!(load(&path, "2:2"), None);
        let _ = std::fs::remove_dir_all(dir);
    }
}
