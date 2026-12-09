//! The chat view's link to Claude Code. A Node process per Claude account
//! runs the repo's `chat-server/server.ts` (the Agent SDK, no terminal), and
//! this module relays: commands in through `chat_command`, each line the
//! server prints out as a `chat-event`. The conversations live in that
//! process, so a page that reloads starts its chats again and gets their
//! events back while Claude goes on working.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::remote::RemoteHub;

use crate::popup::log_line;

/// Arkadia runs from its repo's build folder: the server sits beside it.
const SERVER_SCRIPT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../chat-server/server.ts");
/// Antigravity ACP chat server (`agy acp`), beside `server.ts`.
const ANTIGRAVITY_SCRIPT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../chat-server/antigravity.ts");

/// After the first chat server: the chats restored at launch start first.
const UPDATE_DELAY: Duration = Duration::from_secs(120);
/// Then once a day while Arkadia runs.
const UPDATE_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
/// A `claude update` still running past this is stopped: a version weighs
/// some 335 MB, so a slow line needs time.
const UPDATE_TIMEOUT: Duration = Duration::from_secs(20 * 60);
static UPDATER: Once = Once::new();

/// Claude Code updates itself while a terminal runs it; its docs don't say it
/// does when only the Agent SDK runs it. So the chats run `claude update`
/// themselves: two minutes after the first server, then once a day (Alexis,
/// 31/10/2026). A new version takes effect at the next chat. Hidden, its
/// outcome in the log.
fn keep_claude_current() {
    UPDATER.call_once(|| {
        std::thread::spawn(|| {
            std::thread::sleep(UPDATE_DELAY);
            loop {
                run_claude_update();
                std::thread::sleep(UPDATE_EVERY);
            }
        });
    });
}

fn run_claude_update() {
    let Some(bin) = crate::claude_cli::claude_binary() else {
        log_line("claude update: claude binary not found");
        return;
    };
    let mut cmd = Command::new(bin);
    cmd.arg("update")
        // The main account's config: the binary is the same for all.
        .env_remove("CLAUDE_CONFIG_DIR")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: never flash a console over the app.
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            log_line(&format!("claude update: {e}"));
            return;
        }
    };
    // Read on their own threads: a full pipe would stall the update.
    let drain = |pipe: Option<Box<dyn std::io::Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let out = drain(child.stdout.take().map(|p| Box::new(p) as _));
    let err = drain(child.stderr.take().map(|p| Box::new(p) as _));
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.to_string(),
            Ok(None) if started.elapsed() > UPDATE_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                // A child of claude may still hold the pipes: no wait on them.
                log_line("claude update: stopped after 20 min");
                return;
            }
            Ok(None) => std::thread::sleep(Duration::from_secs(1)),
            Err(e) => break e.to_string(),
        }
    };
    let text = format!(
        "{} {}",
        out.join().unwrap_or_default(),
        err.join().unwrap_or_default()
    );
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    log_line(&format!(
        "claude update ({status}): {}",
        crate::sessions::truncate_for_ui(&text, 300)
    ));
}

struct Server {
    stdin: ChildStdin,
    child: Child,
}

/// One chat server per Claude account (`main` for the main one).
#[derive(Default, Clone)]
pub struct ChatServers(Arc<Mutex<HashMap<String, Server>>>);

fn account_key(account_id: Option<&str>) -> String {
    account_id.unwrap_or("main").to_string()
}

/// Set for a chat's Claude Code: `arkadia-notify.ps1` then writes nothing (no
/// signal, no pane map). The page notifies from the chat's own state
/// (`useChatNotify`) and rings its badge from it.
pub const CHAT_MARKER: &str = "ARKADIA_CHAT";

/// What a chat's Claude Code and its hooks get from Arkadia, as a pane's
/// shell does (`terminal::spawn_terminal`): the pane id the hooks report,
/// the chat marker, and the Lab's marker, or the artifact inbox's `BROWSER`
/// in the daily app.
fn chat_env(chat_id: &str) -> Value {
    let mut env = serde_json::Map::new();
    env.insert("ARKADIA_PANE_ID".into(), json!(chat_id));
    env.insert(CHAT_MARKER.into(), json!("1"));
    if crate::lab::LAB {
        env.insert(crate::lab::PANE_MARKER.into(), json!("1"));
    } else if let Some(browser) = crate::artifact_inbox::browser_command() {
        env.insert("BROWSER".into(), json!(browser));
    }
    Value::Object(env)
}

/// A start carries the chat's variables; other commands go as they are.
fn with_chat_env(mut command: Value) -> Value {
    if command["type"] == "start" {
        if let Some(chat_id) = command["chatId"].as_str().map(str::to_string) {
            command["env"] = chat_env(&chat_id);
        }
    }
    command
}

/// What a chat server's Claude Code pays with.
enum Launch {
    /// A subscription: a secondary account's `CLAUDE_CONFIG_DIR`, none for
    /// the main one (rule of `accounts`).
    Subscription(Option<PathBuf>),
    /// The API credits (`credits::ACCOUNT`): the main config dir, so its
    /// sessions are the others', and the key, which Claude Code then takes
    /// over the claude.ai sign-in.
    Credits(String),
    /// The local model (`local_model::ACCOUNT`): the main config dir too,
    /// and the server on this PC instead of Anthropic's.
    Local(Box<crate::local_model::Config>),
    /// Google Antigravity (`antigravity::ACCOUNT`): drives `agy acp` via
    /// `chat-server/antigravity.ts`, never Claude Code.
    Antigravity(PathBuf),
}

/// The credits' server alone gets the key; a subscription account never
/// does, a key on disk or not. Read here, at the server's start only, as
/// the local model's config and the `agy` binary path.
fn launch_for(
    account: &str,
    key: impl FnOnce() -> Option<String>,
    config_dir: impl FnOnce() -> Option<PathBuf>,
    local: impl FnOnce() -> Result<crate::local_model::Config, String>,
    antigravity: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<Launch, String> {
    if account == crate::credits::ACCOUNT {
        return key()
            .map(Launch::Credits)
            .ok_or_else(|| "clé API des crédits absente ou invalide".to_string());
    }
    if account == crate::local_model::ACCOUNT {
        return local().map(|config| Launch::Local(Box::new(config)));
    }
    if account == crate::antigravity::ACCOUNT {
        return antigravity().map(Launch::Antigravity);
    }
    Ok(Launch::Subscription(config_dir()))
}

/// The server's process: its account key, and the env of its [`Launch`].
fn server_command(account: &str, launch: &Launch) -> Command {
    let mut cmd = Command::new("node");
    let script = match launch {
        Launch::Antigravity(_) => ANTIGRAVITY_SCRIPT,
        _ => SERVER_SCRIPT,
    };
    cmd.arg(script)
        // Its own account key: a visual's check names it, so a reloaded page
        // sends its report back here (`chatCommandFor`).
        .env("ARKADIA_CHAT_ACCOUNT", account)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match launch {
        Launch::Subscription(dir) => {
            match dir {
                Some(dir) => cmd.env("CLAUDE_CONFIG_DIR", dir),
                None => cmd.env_remove("CLAUDE_CONFIG_DIR"),
            };
            crate::credits::scrub(&mut cmd);
        }
        Launch::Credits(key) => {
            cmd.env_remove("CLAUDE_CONFIG_DIR")
                // A token would win over the key.
                .env_remove("ANTHROPIC_AUTH_TOKEN")
                .env(crate::credits::KEY_VAR, key)
                // Subagents ask for `opus`, or `fable`: Opus 5.5 there too.
                .env(crate::credits::OPUS_ALIAS_VAR, crate::credits::MODEL)
                .env(crate::credits::FABLE_ALIAS_VAR, crate::credits::MODEL);
        }
        Launch::Local(config) => {
            cmd.env_remove("CLAUDE_CONFIG_DIR");
            // The local server never gets the credits' key.
            crate::credits::scrub(&mut cmd);
            cmd.envs(crate::local_model::claude_env(config));
        }
        Launch::Antigravity(bin) => {
            cmd.env_remove("CLAUDE_CONFIG_DIR")
                .env("ARKADIA_AGY_BIN", bin);
            // Antigravity never gets the Claude credits key.
            crate::credits::scrub(&mut cmd);
        }
    }
    cmd
}

/// Starts the account's server.
fn spawn_server(app: &AppHandle, account_id: Option<&str>) -> Result<Server, String> {
    let account = account_key(account_id);
    if account != crate::antigravity::ACCOUNT {
        keep_claude_current();
    }
    let launch = launch_for(
        &account,
        crate::credits::api_key,
        || crate::accounts::prepare_launch(account_id),
        crate::local_model::config,
        crate::antigravity::binary,
    )?;
    let mut cmd = server_command(&account, &launch);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: never flash a console over the app.
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Node introuvable pour le chat : {e}"))?;
    let stdin = child.stdin.take().ok_or("chat : pas d'entrée")?;
    let stdout = child.stdout.take().ok_or("chat : pas de sortie")?;
    let stderr = child.stderr.take().ok_or("chat : pas de sortie d'erreur")?;

    let out_app = app.clone();
    let out_account = account.clone();
    std::thread::spawn(move || {
        // The phones showing a chat get its events too; a line addressed to
        // one phone (its replay, its own reads) never reaches the page.
        let hub = out_app.state::<Arc<RemoteHub>>().inner().clone();
        // The local chat server says whether its chats are at work: that
        // word, never its other lines, holds the model's server up.
        let local = out_account == crate::local_model::ACCOUNT;
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if let Some(busy) = local
                .then(|| crate::local_model::busy_report(&line))
                .flatten()
            {
                crate::local_model::chats_busy(busy);
                continue;
            }
            if hub.chat_line(&line) {
                let _ = out_app.emit("chat-event", line);
            }
        }
        // Before the page hears of it: the chats it starts again count anew.
        if local {
            crate::local_model::server_gone();
        }
        let exit = json!({ "type": "server_exit", "account": out_account }).to_string();
        hub.chat_server_exit(&exit);
        let _ = out_app.emit("chat-event", exit);
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines() {
            let Ok(line) = line else { break };
            log_line(&format!("[chat {account}] {line}"));
        }
    });
    Ok(Server { stdin, child })
}

impl ChatServers {
    /// Ends the chat of a pane that closes, whatever its account: every
    /// server running gets the close (one with no such chat ignores it).
    /// `ended`: the pane is gone, what its Claude Code left running goes too
    /// (`chat-server/reap.ts`); a switch closes the chat from the page.
    /// On its own thread: `close_terminal` runs on the main thread, and the
    /// lock may be held a while (a server starting, a large message sent).
    pub fn close_chat(&self, chat_id: &str) {
        let line = format!(
            "{}\n",
            json!({ "type": "close", "chatId": chat_id, "ended": true })
        );
        let servers = self.clone();
        let chat_id = chat_id.to_string();
        std::thread::spawn(move || {
            // The last local chat takes the local model's server along.
            crate::local_model::chat_closed(&chat_id);
            for server in servers.0.lock().values_mut() {
                let _ = server.stdin.write_all(line.as_bytes());
                let _ = server.stdin.flush();
            }
        });
    }
}

/// The page's words for a chat whose server is gone (`SERVER_GONE`): a
/// phone's catch-up of such a chat gets them, and shows it ended.
const SERVER_GONE: &str = "Le serveur du chat s'est arrêté";

/// Whether a command may start its account's server. A phone's catch-up
/// (`phone_replay`) never does: no server, no chat to replay, and starting
/// one that dies at once would loop with the phone's next catch-up.
fn starts_server(command: &Value) -> bool {
    command["type"] != "phone_replay"
}

/// Sends one command to the chat server of `account_id`, started on first
/// use and again if it ended. A local chat's message first waits for the
/// local model (`local_model::before_command`).
// Off the main thread: it may start a process and sync an account's files.
// A real `async fn`: the wait for the model must not hold a thread.
#[tauri::command]
pub async fn chat_command(
    account_id: Option<String>,
    command: Value,
    servers: State<'_, ChatServers>,
    app: AppHandle,
) -> Result<(), String> {
    // Held until the command is written: the chat's next message waits.
    let _turn = if account_key(account_id.as_deref()) == crate::local_model::ACCOUNT {
        crate::local_model::before_command(&command).await?
    } else {
        None
    };
    send_command(account_id, command, &servers, &app)
}

fn send_command(
    account_id: Option<String>,
    command: Value,
    servers: &ChatServers,
    app: &AppHandle,
) -> Result<(), String> {
    let starts = starts_server(&command);
    let mut line = serde_json::to_string(&with_chat_env(command)).map_err(|e| e.to_string())?;
    line.push('\n');
    let key = account_key(account_id.as_deref());
    let mut map = servers.0.lock();
    let alive = map
        .get_mut(&key)
        .is_some_and(|s| matches!(s.child.try_wait(), Ok(None)));
    if !alive {
        if !starts {
            return Err(SERVER_GONE.into());
        }
        map.insert(key.clone(), spawn_server(app, account_id.as_deref())?);
    }
    let server = map.get_mut(&key).ok_or("chat : serveur absent")?;
    server
        .stdin
        .write_all(line.as_bytes())
        .and_then(|()| server.stdin.flush())
        .map_err(|e| format!("chat : envoi impossible : {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_phone_catch_up_never_starts_a_server() {
        assert!(!starts_server(&json!({ "type": "phone_replay", "chatId": "c" })));
        assert!(starts_server(&json!({ "type": "start", "chatId": "c" })));
        assert!(starts_server(&json!({ "type": "send", "chatId": "c" })));
    }

    #[test]
    fn a_start_gets_the_pane_id_and_nothing_else_changes() {
        let start = with_chat_env(json!({ "type": "start", "chatId": "p1", "cwd": "C:/x" }));
        assert_eq!(start["env"]["ARKADIA_PANE_ID"], "p1");
        // The notify hook skips a chat: its page notifies.
        assert_eq!(start["env"][CHAT_MARKER], "1");
        assert_eq!(start["cwd"], "C:/x");
        let send = json!({ "type": "send", "chatId": "p1", "text": "t" });
        assert_eq!(with_chat_env(send.clone()), send);
    }

    /// The env a server gets: `Some(value)` set, `None` removed, absent untouched.
    fn env_of(cmd: &Command, name: &str) -> Option<Option<String>> {
        cmd.get_envs()
            .find(|(k, _)| *k == name)
            .map(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
    }

    /// The local model's config, as `local-model.json` gives it.
    fn local_config() -> Result<crate::local_model::Config, String> {
        serde_json::from_value(json!({
            "model": "qwen-local",
            "port": 8086,
            "python": "C:/Strata/python.exe",
            "server": "C:/Strata/serve/server.py",
            "cwd": "C:/Strata",
            "config": "C:/Strata/run.json"
        }))
        .map_err(|e| e.to_string())
    }

    fn agy_bin() -> Result<PathBuf, String> {
        Ok(PathBuf::from("C:/agy/bin/agy.exe"))
    }

    #[test]
    fn only_the_credits_server_gets_the_api_key() {
        let key = || Some("sk-ant-test".to_string());
        let dir = || Some(PathBuf::from("C:/acc"));
        for account in ["main", "1e37cada"] {
            let launch = launch_for(account, key, dir, local_config, agy_bin).unwrap();
            let cmd = server_command(account, &launch);
            // Removed, even when Arkadia itself inherited one.
            assert_eq!(env_of(&cmd, crate::credits::KEY_VAR), Some(None), "{account}");
            assert_eq!(env_of(&cmd, "CLAUDE_CONFIG_DIR"), Some(Some("C:/acc".into())));
            // Anthropic's servers, not the local one.
            assert_eq!(env_of(&cmd, "ANTHROPIC_BASE_URL"), None, "{account}");
        }
        let launch = launch_for(crate::credits::ACCOUNT, key, dir, local_config, agy_bin).unwrap();
        let cmd = server_command(crate::credits::ACCOUNT, &launch);
        assert_eq!(env_of(&cmd, crate::credits::KEY_VAR), Some(Some("sk-ant-test".into())));
        // The main config dir: its sessions are every account's.
        assert_eq!(env_of(&cmd, "CLAUDE_CONFIG_DIR"), Some(None));
        for alias in [crate::credits::OPUS_ALIAS_VAR, crate::credits::FABLE_ALIAS_VAR] {
            assert_eq!(env_of(&cmd, alias), Some(Some(crate::credits::MODEL.into())), "{alias}");
        }
        assert_eq!(env_of(&cmd, "ARKADIA_CHAT_ACCOUNT"), Some(Some("api".into())));
        // Never on its command line.
        assert!(!cmd.get_args().any(|a| a.to_string_lossy().contains("sk-ant")));
        // No key on disk: the credits' server does not start.
        assert!(launch_for(crate::credits::ACCOUNT, || None, dir, local_config, agy_bin).is_err());
    }

    #[test]
    fn the_local_server_talks_to_this_pc_on_the_main_config_dir() {
        let key = || Some("sk-ant-test".to_string());
        let dir = || Some(PathBuf::from("C:/acc"));
        let account = crate::local_model::ACCOUNT;
        let launch = launch_for(account, key, dir, local_config, agy_bin).unwrap();
        let cmd = server_command(account, &launch);
        // The main config dir: its skills, memories and sessions.
        assert_eq!(env_of(&cmd, "CLAUDE_CONFIG_DIR"), Some(None));
        // Never the credits' key, even when Arkadia itself inherited one.
        assert_eq!(env_of(&cmd, crate::credits::KEY_VAR), Some(None));
        // No `/v1`: Claude Code adds it.
        assert_eq!(
            env_of(&cmd, "ANTHROPIC_BASE_URL"),
            Some(Some("http://127.0.0.1:8086".into()))
        );
        assert!(matches!(env_of(&cmd, "ANTHROPIC_AUTH_TOKEN"), Some(Some(t)) if !t.is_empty()));
        // The local model for every role an agent may ask for.
        for var in [
            "ANTHROPIC_MODEL",
            "ANTHROPIC_SMALL_FAST_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            crate::credits::OPUS_ALIAS_VAR,
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            crate::credits::FABLE_ALIAS_VAR,
            "CLAUDE_CODE_SUBAGENT_MODEL",
        ] {
            assert_eq!(env_of(&cmd, var), Some(Some("qwen-local".into())), "{var}");
        }
        assert_eq!(env_of(&cmd, "ARKADIA_CHAT_ACCOUNT"), Some(Some("local".into())));
        // No usable `local-model.json`: no local server.
        let missing = || Err("Mode local indisponible : pas de local-model.json".to_string());
        assert!(launch_for(account, key, dir, missing, agy_bin).is_err());
    }

    #[test]
    fn the_antigravity_server_runs_its_own_script_without_claude_keys() {
        let key = || Some("sk-ant-test".to_string());
        let dir = || Some(PathBuf::from("C:/acc"));
        let account = crate::antigravity::ACCOUNT;
        let launch = launch_for(account, key, dir, local_config, agy_bin).unwrap();
        let cmd = server_command(account, &launch);
        assert!(cmd.get_args().any(|a| a.to_string_lossy().ends_with("antigravity.ts")));
        assert_eq!(env_of(&cmd, "CLAUDE_CONFIG_DIR"), Some(None));
        assert_eq!(env_of(&cmd, crate::credits::KEY_VAR), Some(None));
        assert_eq!(env_of(&cmd, "ANTHROPIC_BASE_URL"), None);
        assert_eq!(env_of(&cmd, "ARKADIA_CHAT_ACCOUNT"), Some(Some("antigravity".into())));
        assert_eq!(env_of(&cmd, "ARKADIA_AGY_BIN"), Some(Some("C:/agy/bin/agy.exe".into())));
        let missing = || Err("Antigravity introuvable".to_string());
        assert!(launch_for(account, key, dir, local_config, missing).is_err());
    }

    #[test]
    fn the_server_script_sits_in_the_repo() {
        assert!(
            std::path::Path::new(SERVER_SCRIPT).is_file(),
            "{SERVER_SCRIPT}"
        );
        assert!(
            std::path::Path::new(ANTIGRAVITY_SCRIPT).is_file(),
            "{ANTIGRAVITY_SCRIPT}"
        );
    }
}
