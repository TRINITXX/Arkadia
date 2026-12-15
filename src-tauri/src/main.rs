// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // First, while no thread exists: never pass a launching Claude session's
    // markers on to our terminals (they would save no transcript).
    arkadia_lib::forget_parent_claude_session();
    // Nor what the other Arkadia (daily or Lab) left for its own (see `lab`).
    arkadia_lib::lab::forget_foreign_vars();
    // Run by the hidden dictation Claude Code as its prompt hook (see `voice`).
    if let Some(dir) = arkadia_lib::voice::capture_dir_arg() {
        return arkadia_lib::voice::capture(&dir);
    }
    // Started as a pane's BROWSER: hand the link on and leave (see `artifact_inbox`).
    if let Some((target, pane)) = arkadia_lib::artifact_inbox::forward_request() {
        return arkadia_lib::artifact_inbox::forward(&target, pane.as_deref());
    }
    // A paired Chrome profile's saved tab groups, emptied out of Arkadia's
    // process (see `chrome_tab_groups`).
    if let Some(profile) = arkadia_lib::chrome_tab_groups::tidy_arg() {
        return arkadia_lib::chrome_tab_groups::run_child(&profile);
    }
    // A Claude in Chrome browser id, read from a copy of its store out of
    // Arkadia's process (see `chrome_pairing`).
    if let Some(store) = arkadia_lib::chrome_pairing::read_arg() {
        return arkadia_lib::chrome_pairing::run_child(&store);
    }
    // macOS: the ids of a profile of Claude's own Chrome, read the same way
    // (see `mac_chrome`).
    #[cfg(target_os = "macos")]
    if let Some(store) = arkadia_lib::mac_chrome::read_arg() {
        return arkadia_lib::mac_chrome::run_child(&store);
    }
    // The phone companion's always-on gate: same exe, no window (see `gate`).
    if arkadia_lib::gate::is_gate_mode() {
        return arkadia_lib::gate::run();
    }
    // macOS: the login shell's PATH, before anything spawns (see `login_path`).
    arkadia_lib::login_path::adopt();
    arkadia_lib::run()
}
