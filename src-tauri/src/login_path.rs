//! The user's PATH, for an app started from the Finder or the Dock.
//!
//! macOS gives such an app launchd's minimal PATH (`/usr/bin:/bin:/usr/sbin:
//! /sbin`): no Homebrew, no `~/.local/bin`, so neither `claude`
//! (`claude_cli.rs`) nor `node` (the chat server, `chat.rs`) is found. At
//! start, before any thread or child exists, the login shell is asked for its
//! PATH once, and the process takes it, the usual places added after it in
//! case the shell is slow, broken or says nothing. Windows: nothing to do, an
//! app started from Explorer gets the user's PATH.
//!
//! Nor does such an app get a `LANG` (Terminal sets it, launchd does not):
//! without one, zsh, Claude Code and the tools in the terminals and the hidden
//! dictation Claude (`voice.rs`) run in the C locale, where zsh shows an
//! accented letter as its bytes. The process takes a UTF-8 one when it has none, as the Mac
//! shell app gave its hidden Claude (`mac/src-tauri/src/voice.rs`).

// The pure parts only run on macOS, and in the tests everywhere.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

/// Marks the PATH in the shell's output: an interactive shell's startup files
/// may print a banner, a prompt or a warning around it.
const MARK: &str = "__ARKADIA_PATH__";

/// Where the user's tools live on a Mac when the shell does not say.
fn fallback_dirs(home: Option<&str>) -> Vec<String> {
    let mut dirs = vec!["/opt/homebrew/bin".to_owned(), "/usr/local/bin".to_owned()];
    if let Some(home) = home {
        dirs.push(format!("{}/.local/bin", home.trim_end_matches('/')));
    }
    dirs
}

/// The `LANG` given to an app started without one.
const FALLBACK_LANG: &str = "en_US.UTF-8";

/// The `LANG` the process must take, if any: only when it has none (an empty
/// one counts as none), never over the user's own.
fn missing_lang(current: Option<&std::ffi::OsStr>) -> Option<&'static str> {
    current
        .is_none_or(|lang| lang.is_empty())
        .then_some(FALLBACK_LANG)
}

/// The PATH between the two marks of the shell's output, if it is there.
fn parse_shell_path(output: &str) -> Option<&str> {
    let start = output.find(MARK)? + MARK.len();
    let len = output[start..].find(MARK)?;
    let path = output[start..start + len].trim();
    (!path.is_empty()).then_some(path)
}

/// The PATH the process runs with: the login shell's, then what the process
/// had that it lacks, then the usual places, each directory once.
fn merge_path(login: Option<&str>, current: &str, home: Option<&str>) -> String {
    let mut dirs: Vec<String> = Vec::new();
    let from_shell = login.unwrap_or_default().split(':');
    let fallbacks = fallback_dirs(home);
    for dir in from_shell
        .chain(current.split(':'))
        .chain(fallbacks.iter().map(String::as_str))
    {
        if !dir.is_empty() && !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.to_owned());
        }
    }
    dirs.join(":")
}

/// Takes the login shell's PATH, and a UTF-8 `LANG` if none (see the module
/// doc). Call from `main` before
/// any other thread exists: it sets an environment variable (its own reader
/// thread never reads the environment).
#[cfg(target_os = "macos")]
pub fn adopt() {
    let home = dirs::home_dir().and_then(|h| h.to_str().map(str::to_owned));
    let current = std::env::var("PATH").unwrap_or_default();
    let login = read_login_path();
    let merged = merge_path(login.as_deref(), &current, home.as_deref());
    std::env::set_var("PATH", merged);
    if let Some(lang) = missing_lang(std::env::var_os("LANG").as_deref()) {
        std::env::set_var("LANG", lang);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn adopt() {}

/// The login shell's PATH, or `None` if it does not answer within a few
/// seconds. Interactive (`-i`) too: zsh users set PATH in `~/.zshrc` as often
/// as in `~/.zprofile`.
#[cfg(target_os = "macos")]
fn read_login_path() -> Option<String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;

    /// A shell slower than this costs the launch too much: the fallback is good enough.
    const TIMEOUT: Duration = Duration::from_secs(3);

    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| s.starts_with('/'))
        .unwrap_or_else(|| "/bin/zsh".to_owned());
    extern "C" {
        fn setsid() -> i32;
    }
    let script = format!("printf '{MARK}%s{MARK}' \"$PATH\"");
    let mut command = Command::new(&shell);
    command
        .args(["-l", "-i", "-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Its own session, without a terminal: an interactive shell takes over
    // the terminal of an Arkadia started from one (`tauri dev`), and killed
    // before it gives it back, Ctrl+C would no longer reach Arkadia.
    // SAFETY: `setsid` is async-signal-safe, the only call between fork and exec.
    unsafe {
        command.pre_exec(|| {
            setsid();
            Ok(())
        });
    }
    let mut child = command.spawn().ok()?;
    let mut out = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    // Read until the PATH is in, not until the pipe ends: a program the
    // startup files leave in the background may hold it open. This thread
    // never touches the environment, which `adopt` then sets.
    std::thread::spawn(move || {
        let mut text = String::new();
        let mut buf = [0u8; 4096];
        while let Ok(n) = out.read(&mut buf) {
            if n == 0 {
                break;
            }
            text.push_str(&String::from_utf8_lossy(&buf[..n]));
            if let Some(path) = parse_shell_path(&text) {
                let _ = tx.send(path.to_owned());
                return;
            }
        }
    });
    let path = rx.recv_timeout(TIMEOUT).ok();
    // A moment to leave on its own (`~/.zlogout`), then killed either way.
    for _ in 0..10 {
        if !matches!(child.try_wait(), Ok(None)) {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = child.kill();
    let _ = child.wait();
    if path.is_none() {
        crate::popup::log_line(&format!(
            "[path] no PATH from {shell} within {}s - usual places added",
            TIMEOUT.as_secs()
        ));
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_path_among_what_the_shell_prints() {
        let out = format!("Welcome!\n{MARK}/opt/homebrew/bin:/usr/bin{MARK}%\n");
        assert_eq!(parse_shell_path(&out), Some("/opt/homebrew/bin:/usr/bin"));
        assert_eq!(parse_shell_path("no marks at all"), None);
        assert_eq!(parse_shell_path(&format!("{MARK}/usr/bin")), None);
        assert_eq!(parse_shell_path(&format!("{MARK}{MARK}")), None);
    }

    #[test]
    fn the_shells_path_comes_first_and_nothing_twice() {
        assert_eq!(
            merge_path(
                Some("/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin"),
                "/usr/bin:/bin:/usr/sbin:/sbin",
                Some("/Users/me"),
            ),
            "/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin"
        );
    }

    #[test]
    fn a_missing_lang_gets_utf8_and_the_users_own_stays() {
        use std::ffi::OsStr;
        assert_eq!(missing_lang(None), Some("en_US.UTF-8"));
        assert_eq!(missing_lang(Some(OsStr::new(""))), Some("en_US.UTF-8"));
        assert_eq!(missing_lang(Some(OsStr::new("fr_FR.UTF-8"))), None);
    }

    #[test]
    fn without_the_shell_the_usual_places_follow_the_finders_path() {
        assert_eq!(
            merge_path(None, "/usr/bin:/bin:/usr/sbin:/sbin", Some("/Users/me/")),
            "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:/Users/me/.local/bin"
        );
        assert_eq!(
            merge_path(None, "", None),
            "/opt/homebrew/bin:/usr/local/bin"
        );
    }
}
