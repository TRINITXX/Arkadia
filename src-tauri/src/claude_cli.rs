//! Where the `claude` command line lives on this machine.

use std::path::PathBuf;

/// The `claude` executable. `PATH` is not enough: an app started from Explorer
/// does not inherit the shell's, and the binary lives in `~/.local/bin`.
pub(crate) fn claude_binary() -> Option<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join(".local").join("bin"));
        roots.push(home.join("AppData").join("Roaming").join("npm"));
    }
    if let Ok(path) = std::env::var("PATH") {
        roots.extend(std::env::split_paths(&path));
    }
    let names = if cfg!(windows) {
        &["claude.exe", "claude.cmd", "claude"][..]
    } else {
        &["claude"][..]
    };
    for root in roots {
        for name in names {
            let p = root.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}
