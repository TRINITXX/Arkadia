mod accounts;
mod agent_registry;
mod antigravity;
pub mod artifact_inbox;
mod artifact_snip;
mod artifact_view;
mod chat;
mod chrome_mirror;
pub mod chrome_pairing;
mod claude_config;
mod chrome_profile;
pub mod chrome_tab_groups;
mod chrome_view;
mod claude_cli;
mod claude_watcher;
mod conversation;
mod credits;
// Test bridge (`scripts/mac-check.sh eval`): debug builds only, never released.
#[cfg(debug_assertions)]
mod debug_bridge;
mod dictation_mute;
mod durable_file;
mod exe_link;
// Only consumed by the release-only single-instance block below; in debug the
// cfg removes that call site, so silence the resulting dead-code lint there.
#[cfg_attr(debug_assertions, allow(dead_code))]
mod external_action;
mod fonts;
pub mod gate;
pub mod lab;
mod local_model;
pub mod login_path;
mod mac_auth;
// The picker's « Photos » tab on the Mac: the iCloud Photos library.
mod mac_photos;
// Claude's own Chrome on the Mac, and its live view in the panel.
#[cfg(target_os = "macos")]
pub mod mac_chrome;
#[cfg(target_os = "macos")]
mod mac_menu;
mod media;
mod messages_only;
mod mic_wake;
mod pane_background;
mod pane_viewers;
mod photos;
mod pip_follow;
mod popup;
mod reminders;
mod remote;
mod render_payload;
mod screenshots;
mod self_update;
mod session_preview;
mod session_search;
mod sessions;
mod simulator;
mod terminal;
pub mod terminal_state;
mod uiwatch;
pub mod visual_frame;
pub mod voice;

use std::path::PathBuf;
use std::sync::Arc;

use agent_registry::AgentRegistry;
use claude_watcher::watcher::run_watcher;
use fonts::get_font_data;
use screenshots::save_screenshot;
use tauri::{Emitter, Manager};
use terminal::{
    close_terminal, get_text_range, list_live_panes, list_message_markers, navigate_message,
    request_render, resize_terminal, scroll_reply_to_top, scroll_terminal, search_terminal,
    send_input, send_mouse_event, set_scrollback_cap, set_shown_panes, spawn_terminal, SessionMap,
};

/// Window-level wiring that must be re-applied every time the main window is
/// created — the freeze watchdog rebuilds it from scratch (see `uiwatch`), and
/// a rebuilt window would otherwise lose these handlers.
pub(crate) fn wire_main_window(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let _ = window.maximize();
    // The panel's Chrome windows are owned by this main (chrome_view).
    crate::chrome_view::set_main(window);
    // When the user alt-tabs back to Arkadia, dismiss any pending background
    // notification — they're now looking at the app.
    let ah = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Focused(true) => crate::popup::dismiss_all(&ah),
        // The artifact window is laid over main's panel: it moves along.
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
            crate::artifact_view::follow(&ah);
            // Minimized or restored too: Chrome never hides with main.
            crate::chrome_view::follow(&ah);
        }
        // A watchdog rebuild: no Chrome window stays owned by a dead main.
        tauri::WindowEvent::Destroyed => crate::chrome_view::release(&ah),
        _ => {}
    });
    // macOS: built hidden, shown once Touch ID unlocked the app (`mac_auth`).
    #[cfg(target_os = "macos")]
    crate::mac_auth::main_window_built(window);
}

/// Variables a Claude Code session sets for the programs it starts. Arkadia
/// started from one (a script Claude ran, a relaunch after an update) would
/// hand them to every terminal, and each Claude there would take itself for a
/// child session and save no transcript at all: four hours of conversations
/// were lost that way on 11/10/2026. User settings for Claude live in its
/// settings.json, never in these.
fn is_inherited_claude_marker(name: &str) -> bool {
    name == "CLAUDECODE" || name == "CLAUDE_PID" || name.starts_with("CLAUDE_CODE_")
}

/// Drops those variables from Arkadia's own environment, so no terminal, gate
/// or tool it starts inherits them. Call first thing in `main`, before any
/// thread exists.
pub fn forget_parent_claude_session() {
    let inherited: Vec<String> = std::env::vars_os()
        .filter_map(|(name, _)| name.into_string().ok())
        .filter(|name| is_inherited_claude_marker(name))
        .collect();
    for name in inherited {
        std::env::remove_var(name);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // A panic on the main thread ends the process with nothing in the log
    // (stderr is a sink in a windows-subsystem build); write it there first.
    std::panic::set_hook(Box::new(|info| {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("?").to_string();
        let loc = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_default();
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_default();
        popup::log_line(&format!("[panic] thread={name} at {loc}: {msg}"));
    }));

    // Debug builds on macOS: the Touch ID skip stays with this instance, never
    // reaches a pane (`mac_auth`). No thread exists yet.
    #[cfg(all(target_os = "macos", debug_assertions))]
    mac_auth::forget_skip_var();

    // Arkadia Lab only: its first launch starts from the daily projects.
    lab::seed_store();

    let registry: Arc<AgentRegistry> = Arc::new(AgentRegistry::default());
    let remote_hub = Arc::new(remote::RemoteHub::default());

    // `mut` is only used by the release-only single-instance block below.
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();
    // Single-instance is RELEASE-ONLY. In a release build a second launch (e.g.
    // running a fresh build without closing the old one) would start a duplicate
    // app — and a duplicate popup watcher → several popup windows, some routing
    // the wrong conversation; instead we focus the running window and exit. In
    // debug we skip it so `tauri dev` always launches, even alongside a daily
    // instance. Must be the first plugin registered.
    #[cfg(not(debug_assertions))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let action = crate::external_action::parse_external_action(&argv);
            // Focus the running window (previous behaviour), unless the action
            // is meant to stay in the background: a script that opens a tab
            // must not pull Arkadia over the app Alexis is typing in.
            if !action.as_ref().is_some_and(|a| a.stays_in_background()) {
                // macOS: never past the Touch ID lock (`mac_auth`).
                #[cfg(target_os = "macos")]
                crate::mac_auth::reopen(app);
                #[cfg(not(target_os = "macos"))]
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            // If this second launch carried an action (--wt-*, --tab-add,
            // --chat-add), forward it to the frontend, which reuses the live
            // project and tab paths. --chat-add reads its prompt file on a
            // thread of its own: this callback runs on the main thread.
            if let Some(action) = action {
                if action.kind == "chat" {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        let action = crate::external_action::load_prompt(action);
                        let _ = app.emit("external-action", action);
                    });
                } else {
                    let _ = app.emit("external-action", action);
                }
            }
        }));
    }
    // macOS: a reload of the page ends its views of Claude's Chrome
    // (`mac_chrome`).
    #[cfg(target_os = "macos")]
    {
        builder = builder.on_page_load(mac_chrome::on_page_load);
    }

    builder
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Videos mentioned in conversations, streamed to the views.
        .register_asynchronous_uri_scheme_protocol(media::PROTOCOL, media::serve_protocol)
        // The shell of the chat's visuals, with their own CSP (`visual_frame`).
        .register_uri_scheme_protocol(visual_frame::PROTOCOL, visual_frame::serve)
        .manage(SessionMap::default())
        .manage(pane_viewers::PaneViewers::default())
        .manage(terminal::ScrollbackConfig::default())
        .manage(conversation::ConvCacheMap::default())
        .manage(sessions::SessionIndex::default())
        .manage(artifact_view::ArtifactView::default())
        .manage(chrome_view::ChromeView::default())
        .manage(artifact_snip::ArtifactSnip::default())
        .manage(registry.clone())
        .manage(popup::PopupQueue::default())
        .manage(uiwatch::UiHealth::default())
        .manage(voice::VoicePane::default())
        .manage(chat::ChatServers::default())
        .manage(remote_hub.clone())
        .setup({
            let registry = registry.clone();
            move |app| {
                let app_handle = app.handle().clone();
                if let Some(window) = app_handle.get_webview_window("main") {
                    wire_main_window(&app_handle, &window);
                }
                #[cfg(target_os = "macos")]
                mac_menu::install(&app_handle);
                // macOS: Touch ID, then the main window (`mac_auth`).
                #[cfg(target_os = "macos")]
                mac_auth::start(&app_handle);
                #[cfg(debug_assertions)]
                debug_bridge::spawn(app_handle.clone());
                // Phone companion server (loopback, behind `tailscale serve`),
                // and the always-on gate that can start Arkadia for the phone.
                // Arkadia Lab leaves both to the daily instance (see `lab`).
                if !lab::LAB {
                    remote::spawn(app_handle.clone(), remote_hub);
                    std::thread::spawn(gate::install);
                }

                // Background-notification popup: watch the hook signal dir and
                // surface a reply popup when Claude is waiting and the main
                // window is unfocused. Arkadia Lab watches its own folder
                // (`popup::signal_dir`), never the daily one.
                {
                    let popup_app = app_handle.clone();
                    let popup_registry = registry.clone();
                    std::thread::spawn(move || {
                        if let Err(e) = popup::run_notify_watcher(popup_app, popup_registry) {
                            eprintln!("[arkadia popup] watcher stopped: {e}");
                        }
                    });
                }
                // Artifacts Claude Code opens by itself, for the panel of their tab.
                if !lab::LAB {
                    let inbox_app = app_handle.clone();
                    std::thread::spawn(move || {
                        if let Err(e) = artifact_inbox::run_watcher(inbox_app) {
                            eprintln!("[arkadia artifacts] inbox watcher stopped: {e}");
                        }
                    });
                }
                // The reminders folder, so a reminder shows up the moment it
                // is dropped (the daily build only).
                reminders::spawn_watcher(app_handle.clone());
                // Claude in Chrome calls of the panes: their Chrome window
                // goes in the artifact panel (chrome_view).
                chrome_view::spawn(app_handle.clone());
                // Each account's Claude in Chrome pairing, on the browser Alexis
                // uses (`chrome_pairing`). The daily build only.
                chrome_pairing::spawn_at_startup();
                // The API credits' balance, read from the Console every 30 min
                // once signed in there (`credits`).
                credits::spawn_poller(app_handle.clone());
                // The local model's state goes to the page (`local_model`).
                local_model::init(app_handle.clone());
                // Cache the `agy` binary lookup before the page polls accounts.
                antigravity::init();
                // Background-task count per pane, for the sidebar badge.
                {
                    let panes_app = app_handle.clone();
                    std::thread::spawn(move || {
                        if let Err(e) = pane_background::run_pane_map_watcher(panes_app) {
                            eprintln!("[arkadia panes] watcher stopped: {e}");
                        }
                    });
                }
                // Twitch PiP window placed beside Arkadia while it is in front.
                // One instance only: two would fight over its rect.
                if pip_follow::ENABLED {
                    pip_follow::spawn();
                }
                // The microphone kept awake while Arkadia is in front: a
                // Bluetooth one would lose a dictation's first words.
                mic_wake::spawn();
                // Chrome falls silent while a dictation is under way.
                dictation_mute::spawn();
                // Nothing inside a wedged webview can repair it, so the
                // watchdog lives out here (see `uiwatch`).
                uiwatch::spawn_watchdog(app.handle().clone());
                // The next version, once this machine has built it (the
                // installed release build only, see `self_update`).
                self_update::spawn(app_handle.clone());
                // Usage of the accounts no running session reports, and the
                // quota hellos (see `accounts`). Arkadia Lab sends them only
                // while the daily Arkadia is closed: never twice, and still
                // there once the Lab replaces it (the user's ask of 01/11/2026).
                if lab::LAB {
                    accounts::spawn_usage_poller(|| !gate::arkadia_running());
                } else {
                    accounts::spawn_usage_poller(|| true);
                }
                // Transcript-image cache housekeeping, off the setup path.
                std::thread::spawn(|| conversation::prune_imgcache(30));
                let claude_root = dirs::home_dir()
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".claude")
                    .join("projects");
                let (utx, urx) = std::sync::mpsc::channel::<claude_watcher::watcher::StateUpdate>();
                let (qtx, qrx) =
                    std::sync::mpsc::channel::<claude_watcher::watcher::SessionQuotaHit>();
                let (_stx, srx) = std::sync::mpsc::channel::<()>();
                std::thread::spawn(move || {
                    let _ = run_watcher(claude_root, utx, qtx, srx);
                });
                // Usage-limit pauses, for the automatic account switch (UI side).
                let quota_app = app_handle.clone();
                std::thread::spawn(move || {
                    while let Ok(q) = qrx.recv() {
                        let _ = quota_app.emit(
                            "claude-quota-hit",
                            QuotaHitEvent {
                                session_id: q.session_id,
                                limit_type: q.hit.limit_type,
                                resets_at: q.hit.resets_at,
                            },
                        );
                    }
                });
                std::thread::spawn(move || {
                    while let Ok(update) = urx.recv() {
                        registry.observe_session(
                            &update.cwd,
                            &update.session_id,
                            update.state.clone(),
                        );
                        let payload = agent_registry::AgentStatePayload::from(&update.state);
                        let event = AgentEvent {
                            session_id: update.session_id,
                            cwd: update.cwd,
                            state: payload,
                        };
                        if let Some(hub) = app_handle.try_state::<Arc<remote::RemoteHub>>() {
                            hub.broadcast_event("agent-state-changed", &event);
                        }
                        let _ = app_handle.emit("agent-state-changed", event);
                    }
                });
                Ok(())
            }
        })
        // The artifact page is remote: `guard` refuses it every app command.
        .invoke_handler(artifact_view::guard(tauri::generate_handler![
            spawn_terminal,
            pip_follow::pip_follow_status,
            pip_follow::pip_follow_save_target,
            pip_follow::pip_follow_clear_target,
            voice::voice_pane,
            chat::chat_command,
            voice::voice_take,
            dictation_mute::dictation_mute_set,
            accounts::accounts_state,
            accounts::account_add,
            accounts::account_remove,
            accounts::account_update,
            accounts::account_set_current,
            accounts::account_report_usage,
            credits::credits_state,
            durable_file::durable_file_read,
            durable_file::durable_file_write,
            credits::credits_refresh,
            credits::credits_console_login,
            local_model::local_model_state,
            local_model::local_model_stop,
            artifact_view::artifact_view_show,
            artifact_view::artifact_view_place,
            artifact_view::artifact_view_reload,
            artifact_view::artifact_view_set_hidden,
            artifact_view::artifact_view_hide_all,
            artifact_view::artifact_view_close,
            artifact_view::artifact_view_close_all,
            simulator::simulator_shutdown,
            chrome_profile::artifact_open_in_browser,
            chrome_profile::chrome_profiles_list,
            chrome_profile::chrome_pairing_get,
            chrome_profile::chrome_pairing_set,
            reminders::reminders_list,
            reminders::reminders_history,
            reminders::reminder_claim,
            reminders::reminder_unclaim,
            reminders::reminder_note_pane,
            reminders::reminder_set_at,
            reminders::reminder_set_repeat,
            reminders::reminder_requeue,
            reminders::reminder_find_session,
            chrome_view::chrome_view_show,
            chrome_view::chrome_view_prepare,
            chrome_view::chrome_view_place,
            chrome_view::chrome_view_hide,
            chrome_view::chrome_view_set_hidden,
            chrome_view::chrome_view_close,
            chrome_view::chrome_view_close_all,
            chrome_view::chrome_view_keys,
            chrome_view::chrome_view_open_parked,
            chrome_view::opencli_view_prepare,
            chrome_view::opencli_view_show,
            chrome_view::opencli_view_close,
            chrome_view::opencli_view_owner,
            // pc1's Chrome filmed for the Mac (its peer link only).
            chrome_mirror::chrome_mirror_open,
            chrome_mirror::chrome_mirror_close,
            chrome_mirror::chrome_mirror_input,
            chrome_mirror::chrome_mirror_resume,
            chrome_view::chrome_mirror_window,
            // An image or video of a chat, read for the other machine's view,
            // and whether a path it shows is a file or a folder here (its
            // peer link only).
            media::peer_media_read,
            media::peer_path_exists,
            // A file of the other machine, written here for a pane of this
            // one (its peer link only).
            remote::upload::peer_upload,
            // A file of this machine read for the page to send it to a pane
            // of the other one (the desktop window only, in no link list).
            media::local_file_part,
            // This machine's clipboard image, read for the page to send it
            // to a pane of the other one (the desktop window only).
            media::clipboard_image_png,
            artifact_snip::artifact_snip_grab,
            artifact_snip::artifact_snip_copy,
            artifact_snip::artifact_snip_cancel,
            send_input,
            resize_terminal,
            set_scrollback_cap,
            request_render,
            set_shown_panes,
            list_live_panes,
            uiwatch::ui_heartbeat,
            close_terminal,
            scroll_terminal,
            scroll_reply_to_top,
            search_terminal,
            list_message_markers,
            navigate_message,
            get_text_range,
            send_mouse_event,
            get_font_data,
            agent_state_for_pane,
            agent_state_for_project,
            open_path,
            run_detached,
            resolve_path_in_pane,
            path_exists,
            debug_build,
            save_screenshot,
            conversation::read_conversation,
            conversation::read_conversation_delta,
            conversation::read_transcript_delta,
            conversation::evict_transcript_cache,
            conversation::pane_session_id,
            conversation::pane_resume_cwd,
            claude_watcher::session_paused_on_limit,
            conversation::pasted_image_path,
            conversation::read_image_bytes,
            conversation::read_last_code_block,
            messages_only::messages_only_get,
            messages_only::messages_only_set,
            sessions::list_claude_sessions,
            sessions::search_claude_sessions,
            session_preview::session_preview,
            session_search::warm_session_index,
            session_search::release_session_index,
            session_search::session_passage,
            photos::command::list_recent_files,
            photos::photo_thumbnail,
            mac_photos::photo_export,
            popup::popup_request_state,
            popup::popup_log_ui,
            popup::popup_set_style,
            popup::popup_set_fullscreen,
            popup::popup_set_notif_width,
            popup::set_pane_projects,
            popup::popup_set_auto_scroll,
            popup::popup_dismiss,
            popup::popup_open_in_main,
            popup::popup_chat_signal,
            remote::remote_publish_state,
            remote::remote_pane_replaced,
            remote::remote_desktop_chat_input,
            remote::remote_reply,
            remote::peer_link::peer_invoke,
            remote::peer_link::peer_act,
            remote::peer_link::peer_result,
            remote::peer_link::peer_state,
            self_update::update_status,
            self_update::update_apply,
            self_update::update_defer,
            // macOS only: Claude's own Chrome (`mac_chrome`). Absent
            // elsewhere, so a call there fails as an unknown command.
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_open,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_open_opencli,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_resize,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_select,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_close_tab,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_navigate,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_history,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_input,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_show_window,
            #[cfg(target_os = "macos")]
            mac_chrome::view::mac_chrome_view_close,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match &event {
            // `code: None` is the runtime noticing that its last window is
            // gone. During a watchdog rebuild that is expected and transient;
            // letting it through quits the app right after "window rebuilt".
            tauri::RunEvent::ExitRequested { code, api, .. } => {
                let rebuilding = app.state::<uiwatch::UiHealth>().is_rebuilding();
                popup::log_line(&format!(
                    "[run] exit requested (code={code:?}, rebuilding={rebuilding})"
                ));
                if code.is_none() && rebuilding {
                    popup::log_line("[run] exit refused - rebuild in progress");
                    api.prevent_exit();
                }
            }
            tauri::RunEvent::Exit => {
                messages_only::forget_all();
                // The Mac's mirror stops filming before its window closes.
                chrome_mirror::on_exit();
                // The panes' Chrome windows close with their sessions.
                chrome_view::on_exit(app);
                // macOS: the views of Claude's Chrome stop (Chrome itself
                // outlives Arkadia).
                #[cfg(target_os = "macos")]
                mac_chrome::close_all();
                // The Twitch PiP goes back where it was before Arkadia came in front.
                if pip_follow::ENABLED {
                    pip_follow::restore_on_exit();
                }
                // Chrome's sound back, should Arkadia quit mid-dictation.
                dictation_mute::restore_on_exit();
                // The local model's server Arkadia started goes with it.
                local_model::on_exit();
                // macOS: a version put off to the next opening goes in.
                self_update::on_exit();
                popup::log_line("[run] exiting");
            }
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Destroyed,
                ..
            } => {
                // Read first: a watchdog rebuild may end while this logs.
                let rebuilding = app.state::<uiwatch::UiHealth>().is_rebuilding();
                popup::log_line(&format!("[run] window destroyed: {label}"));
                terminal::forget_window_panes(app, label);
                // Arkadia closed, not rebuilt: the hidden notification window
                // must not keep the process alive (`popup::close_with_main`),
                // nor the remote client's webview.
                if label == "main" && !rebuilding && app.get_webview_window("main").is_none() {
                    popup::close_with_main(app);
                    remote::client::close_with_main(app);
                }
            }
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { .. },
                ..
            } => popup::log_line(&format!("[run] close requested: {label}")),
            // The Dock icon clicked: the window back, or Touch ID again while
            // the app is still locked (`mac_auth`).
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => mac_auth::reopen(app),
            _ => {}
        });
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct QuotaHitEvent {
    session_id: String,
    limit_type: String,
    /// Unix seconds.
    resets_at: i64,
}

#[derive(serde::Serialize, Clone)]
struct AgentEvent {
    session_id: String,
    cwd: String,
    state: agent_registry::AgentStatePayload,
}

/// Extensions the OS would *execute* rather than *open*. The clicked path comes
/// from untrusted terminal output, so a crafted path to one of these on disk
/// would turn a single click into arbitrary code execution — we refuse them.
/// Document/code types (.txt, .rs, .ts, .json, .html, .png…) stay openable.
const EXECUTABLE_EXTS: &[&str] = &[
    // Windows native / Script Host
    "exe",
    "com",
    "bat",
    "cmd",
    "scr",
    "pif",
    "msi",
    "msp",
    "mst",
    "cpl",
    "msc",
    "vbs",
    "vbe",
    "js",
    "jse",
    "ws",
    "wsf",
    "wsh",
    "hta",
    "lnk",
    "scf",
    "reg",
    "inf",
    "ins",
    "isp",
    "job",
    "application",
    "gadget",
    "url", // PowerShell
    "ps1",
    "psm1",
    "psd1", // Cross-platform / Java / Unix shells
    "jar",
    "sh",
    "bash",
    "zsh",
    "csh",
    "ksh",
    "command",
    "desktop",
    "run",
    "app",
];

/// True if the path's extension is in the executable denylist (case-insensitive).
fn is_executable_ext(p: &std::path::Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| EXECUTABLE_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Opens a file with the OS default application. The path is expected to be
/// resolved to absolute form by the caller. Detached so the launched app's
/// lifetime is independent of ours. Executable types are rejected (see above).
/// A missing text file the user is asked to fill (`is_creatable_missing`) is
/// created empty first, never overwriting one that appeared in the meantime.
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if is_creatable_missing(p) {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(p)
        {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("cannot create {path}: {e}")),
        }
    }
    if !p.exists() {
        return Err(format!("path not found: {path}"));
    }
    if is_executable_ext(p) {
        return Err(format!("refusing to open executable file type: {path}"));
    }
    open::that_detached(&path).map_err(|e| e.to_string())
}

/// Runs `command` via a detached PowerShell process. Detached so it outlives the
/// terminal that requested it — used by the worktree merge flow, where Arkadia
/// closes the requesting terminal and the leftover `git worktree remove` must
/// still run. `cwd` must be a directory NOT inside the worktree being removed.
/// On the Mac, a login zsh runs it (the PATH a Finder launch lacks).
#[tauri::command]
fn run_detached(command: String, cwd: String) -> Result<(), String> {
    use std::process::Command;
    #[cfg(not(windows))]
    {
        use std::os::unix::process::CommandExt;
        use std::process::Stdio;
        let mut c = Command::new("/bin/zsh");
        c.arg("-lc")
            .arg(&command)
            .current_dir(&cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            // A process group of its own: the hangup of a closed terminal
            // never reaches it.
            .process_group(0);
        let mut child = c.spawn().map_err(|e| e.to_string())?;
        // Reaped when it ends, so it never lingers as a zombie.
        std::thread::spawn(move || child.wait());
        Ok(())
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("pwsh.exe");
        c.arg("-NoProfile")
            .arg("-Command")
            .arg(&command)
            .current_dir(&cwd);
        // CREATE_NO_WINDOW (0x08000000) | CREATE_NEW_PROCESS_GROUP (0x200):
        // hidden console of its own, independent of the caller's, so a closed
        // PTY can't kill it. NOT DETACHED_PROCESS (0x8): a console-less pwsh
        // exits 0 without ever running `-Command`.
        c.creation_flags(0x0800_0000 | 0x0000_0200);
        c.spawn().map(|_| ()).map_err(|e| e.to_string())
    }
}

/// `resolve_path_at` for a pane: relative paths are tried against the shell's
/// cwd (OSC 7), then against the folder of the pane's Claude session. A tab
/// that starts Claude straight away never prints a shell prompt, so its OSC 7
/// cwd stays unknown, and Claude names files relative to its own folder anyway.
///
/// `(async)`: the terminal probes every cell the mouse enters, up to three
/// lines per cell, and a line of prose costs 7 to 46 ms of disk checks. On the
/// main thread a sweep across Claude's text queued seconds of probes and the
/// window stopped answering (27/10/2026). Stale answers are dropped by the
/// caller's `probeSeq`.
#[tauri::command(async)]
fn resolve_path_in_pane(
    line: String,
    cwd: Option<String>,
    click: usize,
    pane_id: String,
) -> Option<ResolvedPath> {
    if let Some(found) = resolve_path_at(line.clone(), cwd.clone(), click) {
        return Some(found);
    }
    if let Some(claude_cwd) = conversation::pane_cwd(&pane_id) {
        if cwd.as_deref() != Some(claude_cwd.as_str()) {
            if let Some(found) = resolve_path_at(line.clone(), Some(claude_cwd), click) {
                return Some(found);
            }
        }
    }
    // Only a `…/` token under the cursor is worth the transcript read: a
    // transcript weighs up to hundreds of MB, and `…` shows up all over prose.
    if elided_token_at(&line, click).is_some() {
        let elided = conversation::pane_transcript(&pane_id)
            .and_then(|t| std::fs::read_to_string(t).ok())
            .and_then(|transcript| resolve_elided_path(&line, click, &transcript));
        if elided.is_some() {
            return elided;
        }
    }
    // A file the agent asks the user to create: clicking creates then opens it.
    resolve_missing_path_at(&line, click)
}

/// True when `path` names a file or folder on disk, as written. A path pasted
/// in the chat's input becomes a card only then: `resolve_path_in_pane` also
/// answers for a file to create, which a paste must never attach.
#[tauri::command(async)]
fn path_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

/// True in a debug build (`tauri dev`, `scripts/mac-check.sh run`), whose
/// page may come from a release `vite build` and not know it. The list of
/// projects common to pc1 and the Mac is never exchanged between a debug
/// build and a release one (`fromSameBuild`, src/lib/sharedProjects.ts): the
/// Mac's debug app links to the real pc1 (`peer-link.dev.json`).
#[tauri::command(async)]
fn debug_build() -> bool {
    cfg!(debug_assertions)
}

/// A tool row's `…/.screenshots/x.png`: a display mod keeps only the last parts
/// of a path outside the project. The full spelling is the latest `file_path`
/// of the transcript that ends with what the row shows.
fn resolve_elided_path(line: &str, click: usize, transcript: &str) -> Option<ResolvedPath> {
    let (start, end, tail) = elided_token_at(line, click)?;
    const KEY: &str = "\"file_path\":";
    for (at, _) in transcript.rmatch_indices(KEY) {
        let Some(Ok(path)) = serde_json::Deserializer::from_str(&transcript[at + KEY.len()..])
            .into_iter::<String>()
            .next()
        else {
            continue;
        };
        let norm = path.replace('\\', "/").to_lowercase();
        if norm.ends_with(&format!("/{tail}")) && local_path_exists(&path) {
            return Some(ResolvedPath {
                start,
                end,
                abs_path: path,
                line: None,
                col: None,
            });
        }
    }
    None
}

/// The space-bounded token under `click` when it is an elided `…/` path: its
/// char extent, and what follows the `…/` (slashes forward, lowercase).
fn elided_token_at(line: &str, click: usize) -> Option<(usize, usize, String)> {
    let chars: Vec<char> = line.chars().collect();
    let n = chars.len();
    if click >= n {
        return None;
    }
    let mut start = click;
    while start > 0 && chars[start - 1] != ' ' {
        start -= 1;
    }
    let mut end = click + 1;
    while end < n && chars[end] != ' ' {
        end += 1;
    }
    let token: String = chars[start..end].iter().collect();
    let tail = token
        .strip_prefix("…/")
        .or_else(|| token.strip_prefix("…\\"))?
        .replace('\\', "/")
        .to_lowercase();
    (!tail.is_empty()).then_some((start, end, tail))
}

/// A file path located inside a terminal line by `resolve_path_at`. `start`/`end`
/// are char indices into the line (end exclusive) for the highlight extent.
#[derive(serde::Serialize)]
struct ResolvedPath {
    start: usize,
    end: usize,
    abs_path: String,
    line: Option<u32>,
    col: Option<u32>,
}

/// Joins a possibly-relative path against `cwd`. Absolute when it has a Windows
/// drive prefix (`C:\` / `C:/`) or starts with a slash/backslash. A leading `~`
/// (alone, or followed by `/` or `\`) expands to the user's home directory.
/// Mirrors the previous frontend `resolveAbsPath`.
fn resolve_against_cwd(path_part: &str, cwd: Option<&str>) -> String {
    // `~`, `~/...`, `~\...` → home directory. The `~` is one ASCII byte, so
    // slicing at [1..] keeps the leading separator (or empties for a bare `~`).
    if path_part == "~" || path_part.starts_with("~/") || path_part.starts_with("~\\") {
        if let Some(home) = dirs::home_dir() {
            let home = home.to_string_lossy();
            return format!("{}{}", home.trim_end_matches(['/', '\\']), &path_part[1..]);
        }
    }
    let b = path_part.as_bytes();
    let is_abs = path_part.starts_with('/')
        || path_part.starts_with('\\')
        || (b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b[2] == b'\\' || b[2] == b'/'));
    match cwd {
        Some(cwd) if !is_abs && !cwd.is_empty() => {
            let sep = if cwd.contains('\\') { '\\' } else { '/' };
            format!("{}{}{}", cwd.trim_end_matches(['/', '\\']), sep, path_part)
        }
        _ => path_part.to_string(),
    }
}

/// True when `path` is a file or folder of this machine. Only a path
/// `media::local_file` accepts is looked at on disk: `Path::exists` on
/// `\\host\share\…`, `/\host\share\…` or the Mac's `/net/host/…` makes this
/// machine connect to another one (on Windows, an SMB sign-in that hands
/// over the user's NTLM hash). The hover asks for every path under the
/// mouse, and the other machine's panes ask through the peer link. WSL's
/// `\\wsl$\…` and `\\wsl.localhost\…` are UNC paths too: refused as well.
fn local_path_exists(path: &str) -> bool {
    media::local_file(path).is_some_and(|p| p.exists())
}

/// Chars that can't appear in a path and therefore bound the candidate window.
fn is_hard_delim(c: char) -> bool {
    matches!(c, '"' | '<' | '>' | '|' | '*' | '?') || c.is_control()
}

/// If `s` ends with `:N` or `:N:M` (digits), returns (path_len, line, col) where
/// `path_len` is the char count of the path portion. Otherwise (s.len(), None, None).
fn strip_line_col(s: &[char]) -> (usize, Option<u32>, Option<u32>) {
    fn trailing_num(s: &[char], end: usize) -> Option<(usize, u32)> {
        let mut i = end;
        while i > 0 && s[i - 1].is_ascii_digit() {
            i -= 1;
        }
        if i == end || i == 0 || s[i - 1] != ':' {
            return None;
        }
        let num: String = s[i..end].iter().collect();
        num.parse::<u32>().ok().map(|v| (i - 1, v))
    }
    let n = s.len();
    if let Some((colon2, b)) = trailing_num(s, n) {
        if let Some((colon1, a)) = trailing_num(s, colon2) {
            return (colon1, Some(a), Some(b));
        }
        return (colon2, Some(b), None);
    }
    (n, None, None)
}

/// Finds the longest existing file path in `line` that covers char index `click`,
/// resolving relative paths against `cwd`. Spaces are allowed inside a path; the
/// filesystem check is what bounds the path, so prose around it (which doesn't
/// resolve to an existing file) is naturally excluded. Executables are skipped.
fn resolve_path_at(line: String, cwd: Option<String>, click: usize) -> Option<ResolvedPath> {
    let (chars, pairs) = path_candidates(&line, click)?;
    // A shell in a network folder: its relative paths are never looked at
    // (`local_path_exists`), only the absolute ones of this machine.
    let cwd = cwd.filter(|c| media::local_file(c).is_some());

    // Second pass only when nothing matched as written: repair separators a
    // Markdown escape swallowed, so a path that really exists always wins.
    for repair in [false, true] {
        for &(s, e) in &pairs {
            let sub = &chars[s..e];
            if !sub.iter().any(|&c| c == '/' || c == '\\') {
                continue; // not path-like
            }
            let (path_len, line_no, col_no) = strip_line_col(sub);
            let path_part: String = sub[..path_len].iter().collect();
            let path_part = path_part.trim();
            if path_part.is_empty() {
                continue;
            }
            let mut abs = resolve_against_cwd(path_part, cwd.as_deref());
            if repair {
                match restore_eaten_dot_separators(&abs) {
                    Some(fixed) => abs = fixed,
                    None => continue,
                }
            }
            let p = std::path::Path::new(&abs);
            if local_path_exists(&abs) && !is_executable_ext(p) {
                return Some(ResolvedPath {
                    start: s,
                    end: e,
                    abs_path: abs,
                    line: line_no,
                    col: col_no,
                });
            }
        }
    }
    None
}

/// Text files a click may create empty before opening them, when an agent
/// names one for the user to fill (`C:\Users\me\keys.txt`).
const CREATABLE_EXTS: &[&str] = &[
    "txt", "md", "json", "jsonc", "csv", "tsv", "log", "env", "ini", "cfg", "conf", "toml", "yaml",
    "yml", "xml", "html", "css", "sql", "ts", "tsx", "jsx", "py", "rs", "go",
];

/// True when `p` is missing but a click may create it: absolute, in an existing
/// folder, with a single-word name and a creatable text extension. The
/// space-free name keeps prose after the path (`x.txt sous`) from qualifying.
fn is_creatable_missing(p: &std::path::Path) -> bool {
    let name_ok = p
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| !n.contains(' '));
    let ext_ok = p
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| CREATABLE_EXTS.contains(&e.to_ascii_lowercase().as_str()));
    // Local first: `exists` and `is_dir` on a network path connect to it.
    let local = p.to_str().is_some_and(|s| media::local_file(s).is_some());
    local
        && p.is_absolute()
        && name_ok
        && ext_ok
        && !p.exists()
        && p.parent().is_some_and(|d| d.is_dir())
}

/// Last resort of `resolve_path_in_pane`: the longest absolute path covering
/// `click` that doesn't exist yet but a click may create (`is_creatable_missing`).
fn resolve_missing_path_at(line: &str, click: usize) -> Option<ResolvedPath> {
    let (chars, pairs) = path_candidates(line, click)?;
    pairs.into_iter().find_map(|(s, e)| {
        let path_part: String = chars[s..e].iter().collect();
        let abs = resolve_against_cwd(path_part.trim(), None);
        is_creatable_missing(std::path::Path::new(&abs)).then_some(ResolvedPath {
            start: s,
            end: e,
            abs_path: abs,
            line: None,
            col: None,
        })
    })
}

/// A line as chars, and the (start, end) char ranges in it that may hold a path.
type PathCandidates = (Vec<char>, Vec<(usize, usize)>);

/// The line as chars, and the (start, end) char ranges around `click` that may
/// hold a path, longest first. `None` when `click` falls outside the line.
fn path_candidates(line: &str, click: usize) -> Option<PathCandidates> {
    // A non-breaking space reads as a space: renderers draw inline code with
    // them (`C:\Claude Desktop\…` keeps its space unbroken), and no real path
    // holds one. One char for one, so `click` and the returned range stand.
    let chars: Vec<char> = line
        .chars()
        .map(|c| if c == '\u{a0}' { ' ' } else { c })
        .collect();
    let n = chars.len();
    if n == 0 || click >= n {
        return None;
    }

    // 1. Window around `click`, bounded by hard delimiters and runs of >=2 spaces.
    let mut win_start = click;
    while win_start > 0 {
        let c = chars[win_start - 1];
        if is_hard_delim(c) || (c == ' ' && win_start >= 2 && chars[win_start - 2] == ' ') {
            break;
        }
        win_start -= 1;
    }
    let mut win_end = click;
    while win_end < n {
        let c = chars[win_end];
        if is_hard_delim(c) || (c == ' ' && win_end + 1 < n && chars[win_end + 1] == ' ') {
            break;
        }
        win_end += 1;
    }
    while win_start < click && chars[win_start] == ' ' {
        win_start += 1;
    }
    while win_end > click + 1 && chars[win_end - 1] == ' ' {
        win_end -= 1;
    }
    if win_start >= win_end {
        return None;
    }

    // 2. Start candidates: window start + after each single space up to click.
    //    End candidates: window end + each single space after click.
    //    Brackets/quotes also split — they often hug a path (`Read(C:\…\x.rs)`)
    //    — but only as *candidates*, never hard bounds, because they can be
    //    part of the path itself (`C:\Program Files (x86)\…`). Longest-first
    //    trial keeps such paths winning when they exist on disk.
    const OPENERS: [char; 4] = ['(', '[', '{', '\''];
    const CLOSERS: [char; 4] = [')', ']', '}', '\''];
    let mut starts = vec![win_start];
    for (i, c) in chars.iter().enumerate().take(click).skip(win_start) {
        if *c == ' ' || OPENERS.contains(c) {
            starts.push(i + 1);
        }
    }
    let mut ends = vec![win_end];
    for (i, c) in chars.iter().enumerate().take(win_end).skip(click + 1) {
        if *c == ' ' || CLOSERS.contains(c) {
            ends.push(i);
        }
    }

    // 3. Every (start, end) covering `click`, longest first: callers keep the
    //    first one that checks out on disk.
    let mut pairs: Vec<(usize, usize)> = Vec::new();
    for &s in &starts {
        for &e in &ends {
            if s <= click && click < e && s < e {
                pairs.push((s, e));
            }
        }
    }
    pairs.sort_by_key(|&(s, e)| std::cmp::Reverse(e - s));
    Some((chars, pairs))
}

/// Markdown renderers (Claude Code's included) read `\.` as an escaped dot and
/// drop the backslash, so `C:\repo\.screenshots\x.mp4` is displayed as
/// `C:\repo.screenshots\x.mp4`. Walks the absolute `abs` component by component
/// and re-inserts a separator before a dot wherever that is the only way to
/// reach an existing entry. `None` when no such spelling exists on disk.
fn restore_eaten_dot_separators(abs: &str) -> Option<String> {
    restore_eaten_dot_separators_via(abs, &media::local_file)
}

/// [`restore_eaten_dot_separators`], each prefix looked at on disk only as
/// `local` gives it back: the walk must never open `/net/host` (nor a link
/// to it) on its way, as `local_path_exists` never does.
fn restore_eaten_dot_separators_via(
    abs: &str,
    local: &dyn Fn(&str) -> Option<std::path::PathBuf>,
) -> Option<String> {
    fn walk(
        prefix: &str,
        head: &str,
        rest: &[&str],
        sep: char,
        local: &dyn Fn(&str) -> Option<std::path::PathBuf>,
    ) -> Option<String> {
        // Split points: the whole component first, then before each inner dot.
        let splits = std::iter::once(head.len())
            .chain(head.match_indices('.').map(|(i, _)| i).filter(|&i| i > 0));
        for i in splits {
            let (dir, tail) = head.split_at(i);
            let next = if prefix.ends_with(['\\', '/']) {
                format!("{prefix}{dir}")
            } else {
                format!("{prefix}{sep}{dir}")
            };
            let Some(p) = local(&next) else { continue };
            let found = if !tail.is_empty() {
                p.is_dir()
                    .then(|| walk(&next, tail, rest, sep, local))
                    .flatten()
            } else if let Some((first, more)) = rest.split_first() {
                p.is_dir()
                    .then(|| walk(&next, first, more, sep, local))
                    .flatten()
            } else {
                p.exists().then_some(next)
            };
            if found.is_some() {
                return found;
            }
        }
        None
    }

    let b = abs.as_bytes();
    let root_len = if b.len() >= 3
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b[2] == b'\\' || b[2] == b'/')
    {
        3
    } else if abs.starts_with('/') {
        1
    } else {
        return None;
    };
    let sep = if abs.contains('\\') { '\\' } else { '/' };
    let comps: Vec<&str> = abs[root_len..]
        .split(['\\', '/'])
        .filter(|c| !c.is_empty())
        .collect();
    let (first, more) = comps.split_first()?;
    walk(&abs[..root_len], first, more, sep, local)
}

#[tauri::command]
fn agent_state_for_pane(
    pane_id: String,
    registry: tauri::State<'_, Arc<AgentRegistry>>,
) -> agent_registry::AgentStatePayload {
    let uuid = uuid::Uuid::parse_str(&pane_id).unwrap_or_else(|_| uuid::Uuid::nil());
    registry.pane_state(uuid)
}

#[tauri::command]
fn agent_state_for_project(
    pane_ids: Vec<String>,
    registry: tauri::State<'_, Arc<AgentRegistry>>,
) -> agent_registry::AgentStatePayload {
    let uuids: Vec<uuid::Uuid> = pane_ids
        .into_iter()
        .filter_map(|s| uuid::Uuid::parse_str(&s).ok())
        .collect();
    registry.project_state(&uuids)
}

#[cfg(test)]
mod tests {
    #[test]
    fn drops_what_a_parent_claude_session_leaves_behind() {
        use super::is_inherited_claude_marker as marker;
        assert!(marker("CLAUDE_CODE_CHILD_SESSION"));
        assert!(marker("CLAUDE_CODE_SESSION_ID"));
        assert!(marker("CLAUDECODE"));
        assert!(marker("CLAUDE_PID"));
        // Arkadia sets this one itself, per pane (accounts).
        assert!(!marker("CLAUDE_CONFIG_DIR"));
        assert!(!marker("PATH"));
    }

    /// A sync command runs on the main thread: while it works, no window
    /// answers. The hover path probe did disk checks there and froze Arkadia
    /// for seconds at a time (27/10/2026). A new command that reads the disk,
    /// starts a process or waits is `(async)`; only one that does none of that
    /// joins this list. Already listed exceptions, run on a click or rarely:
    /// the accounts, `open_path`, `run_detached`, `artifact_open_in_browser`,
    /// `save_screenshot`, `pane_session_id`, `pane_resume_cwd`, `popup_log_ui`.
    #[test]
    fn only_listed_commands_run_on_the_main_thread() {
        const SYNC: &[&str] = &[
            "account_set_current",
            "account_update",
            "accounts_state",
            "agent_state_for_pane",
            "agent_state_for_project",
            "artifact_open_in_browser",
            "close_terminal",
            "dictation_mute_set",
            "evict_transcript_cache",
            "get_text_range",
            "list_live_panes",
            "list_message_markers",
            "mac_chrome_view_close",
            "navigate_message",
            "open_path",
            "pane_resume_cwd",
            "pane_session_id",
            "peer_act",
            "peer_invoke",
            "popup_dismiss",
            "popup_log_ui",
            "popup_open_in_main",
            "popup_request_state",
            "popup_set_auto_scroll",
            "popup_set_fullscreen",
            "popup_set_notif_width",
            "popup_set_style",
            "remote_desktop_chat_input",
            "remote_pane_replaced",
            "remote_publish_state",
            "remote_reply",
            "request_render",
            "resize_terminal",
            "run_detached",
            "save_screenshot",
            "scroll_reply_to_top",
            "scroll_terminal",
            "search_terminal",
            "send_input",
            "send_mouse_event",
            "set_pane_projects",
            "set_scrollback_cap",
            "set_shown_panes",
            "ui_heartbeat",
        ];
        fn sync_commands(dir: &std::path::Path, out: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    sync_commands(&path, out);
                    continue;
                }
                if path.extension().is_none_or(|e| e != "rs") {
                    continue;
                }
                let src = std::fs::read_to_string(&path).unwrap();
                let mut lines = src.lines();
                while let Some(line) = lines.next() {
                    let attr = line.trim();
                    if !attr.starts_with("#[tauri::command") || attr.contains("async") {
                        continue;
                    }
                    let Some(sig) = lines.by_ref().find(|l| l.contains("fn ")) else {
                        break;
                    };
                    if !sig.contains("async fn") {
                        let name = sig.split("fn ").nth(1).unwrap();
                        let name = name.split(['(', '<']).next().unwrap().trim();
                        out.push(name.to_string());
                    }
                }
            }
        }
        let mut found = Vec::new();
        sync_commands(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut found,
        );
        let unlisted: Vec<&String> = found
            .iter()
            .filter(|n| !SYNC.contains(&n.as_str()))
            .collect();
        assert!(
            unlisted.is_empty(),
            "sync commands not listed (make them `(async)` if they touch the disk): {unlisted:?}"
        );
        // An entry the scan no longer finds would let that name turn sync again.
        let stale: Vec<&&str> = SYNC
            .iter()
            .filter(|n| !found.iter().any(|f| f == *n))
            .collect();
        assert!(
            stale.is_empty(),
            "listed but not sync (drop them): {stale:?}"
        );
    }

    #[test]
    fn reads_the_transcript_only_for_an_elided_path_under_the_cursor() {
        let line = "● Voir src/App.tsx… puis …/.screenshots/vue.png";
        assert!(elided_token_at(line, click_at(line, "App", 1)).is_none());
        let (_, _, tail) = elided_token_at(line, click_at(line, "vue", 1)).expect("elided token");
        assert_eq!(tail, ".screenshots/vue.png");
    }

    use super::*;
    use std::fs;

    /// Char index of `needle` in `line`, plus `offset` chars into it.
    fn click_at(line: &str, needle: &str, offset: usize) -> usize {
        let byte_pos = line.find(needle).expect("needle in line");
        line[..byte_pos].chars().count() + offset
    }

    #[cfg(windows)]
    #[test]
    fn run_detached_actually_runs_the_command() {
        // Spawn success is NOT enough: with DETACHED_PROCESS a console-less
        // pwsh exits 0 without ever running `-Command`. Assert the observable
        // side effect instead of the spawn result.
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("ran.txt");
        let cmd = format!("Set-Content -Path '{}' -Value ok", marker.display());
        let cwd = dir.path().to_string_lossy().to_string();
        assert!(run_detached(cmd, cwd).is_ok());
        // pwsh cold-start can take a few seconds on CI-grade machines.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !marker.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        assert!(marker.exists(), "detached pwsh never ran the command");
    }

    #[cfg(not(windows))]
    #[test]
    fn run_detached_runs_the_command_in_its_folder() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("ran.txt");
        let cwd = dir.path().to_string_lossy().to_string();
        assert!(run_detached("pwd > ran.txt".into(), cwd).is_ok());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !fs::read_to_string(&marker).is_ok_and(|s| !s.is_empty())
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        let ran_in = fs::read_to_string(&marker).expect("detached zsh never ran the command");
        assert_eq!(
            fs::canonicalize(ran_in.trim()).unwrap(),
            fs::canonicalize(dir.path()).unwrap()
        );
    }

    #[test]
    fn resolves_absolute_path_with_spaces() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("Program Files").join("My App");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("file.txt");
        fs::write(&file, "x").unwrap();
        let abs = file.to_string_lossy().to_string();
        let line = format!("see {abs} now");
        let click = click_at(&line, "file.txt", 2);
        let r = resolve_path_at(line, None, click).expect("should resolve");
        assert_eq!(r.abs_path, abs);
    }

    #[test]
    fn resolves_path_whose_spaces_are_non_breaking() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("Assets IA");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("cover.jpg");
        fs::write(&file, "x").unwrap();
        let abs = file.to_string_lossy().to_string();
        // Inline code as a display mod draws it: padded, spaces unbreakable.
        let line = format!("Kit : \u{a0}{}\u{a0}", abs.replace(' ', "\u{a0}"));
        let click = click_at(&line, "cover.jpg", 2);
        let r = resolve_path_at(line, None, click).expect("should resolve");
        assert_eq!(r.abs_path, abs);
    }

    #[test]
    fn resolves_elided_tool_row_path_from_the_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let shots = dir.path().join(".screenshots");
        fs::create_dir_all(&shots).unwrap();
        let file = shots.join("kitbash-gaines_v4.png");
        fs::write(&file, "x").unwrap();
        let abs = file.to_string_lossy().to_string();
        let transcript = format!(
            "{{\"input\":{{\"file_path\":{}}}}}\n",
            serde_json::to_string(&abs).unwrap()
        );
        let line = "≡ Read  …/.screenshots/kitbash-gaines_v4.png ▸".to_string();
        let click = click_at(&line, "gaines", 1);
        let r = resolve_elided_path(&line, click, &transcript).expect("should resolve");
        assert_eq!(r.abs_path, abs);
        let chars: Vec<char> = line.chars().collect();
        let extent: String = chars[r.start..r.end].iter().collect();
        assert_eq!(extent, "…/.screenshots/kitbash-gaines_v4.png");
    }

    #[test]
    fn resolves_relative_path_with_spaces_excluding_prose() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().to_string();
        let nested = dir.path().join("src").join("mon dossier");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("x.tsx"), "x").unwrap();
        let line = "Update src/mon dossier/x.tsx here".to_string();
        let click = click_at(&line, "x.tsx", 1);
        let r = resolve_path_at(line.clone(), Some(cwd), click).expect("should resolve");
        let chars: Vec<char> = line.chars().collect();
        let extent: String = chars[r.start..r.end].iter().collect();
        // The "Update " prose prefix must be excluded.
        assert_eq!(extent, "src/mon dossier/x.tsx");
    }

    #[test]
    fn returns_none_for_nonexistent_path() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().to_string();
        let line = "edit foo/bar.txt please".to_string();
        let click = click_at(&line, "bar.txt", 1);
        assert!(resolve_path_at(line, Some(cwd), click).is_none());
    }

    #[test]
    fn never_looks_at_a_path_media_would_not_read() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub").join("shot.png"), "x").unwrap();
        let cwd = dir.path().to_string_lossy().to_string();
        let sep = std::path::MAIN_SEPARATOR;
        // A file that exists, spelled so `media::local_file` refuses it (as
        // it refuses `\\host\share` and `/net/host`). Windows: the folder
        // above as `\\?\C:\…`. macOS: a link to `/dev`, a remote root.
        let elsewhere = if cfg!(windows) {
            format!(r"\\?\{cwd}")
        } else {
            #[cfg(unix)]
            std::os::unix::fs::symlink("/dev", dir.path().join("dev")).unwrap();
            format!("{cwd}/dev")
        };
        let theirs = if cfg!(windows) {
            "sub\\shot.png"
        } else {
            "null"
        };
        assert!(std::path::Path::new(&elsewhere).join(theirs).exists());
        for path in [
            format!("{cwd}{sep}sub{sep}shot.png"),
            format!("{elsewhere}{sep}{theirs}"),
        ] {
            let line = format!("see {path} now");
            let click = click_at(&line, path.rsplit(sep).next().unwrap(), 1);
            let found = resolve_path_at(line, None, click);
            assert_eq!(found.is_some(), !path.starts_with(&elsewhere), "{path}");
        }
        // Nor a relative path in a shell whose folder is one.
        let line = format!("see sub{sep}shot.png now");
        let click = click_at(&line, "shot.png", 1);
        assert!(resolve_path_at(line.clone(), Some(cwd.clone()), click).is_some());
        if cfg!(windows) {
            assert!(resolve_path_at(line, Some(elsewhere), click).is_none());
        }
    }

    #[test]
    fn the_dot_repair_never_walks_past_a_remote_prefix() {
        // The repair pass looks at every prefix on disk: one `local` refuses
        // (`/net`) must stop it there, never `/net/fileserver` opened next.
        let asked = std::cell::RefCell::new(Vec::new());
        let local = |p: &str| -> Option<std::path::PathBuf> {
            asked.borrow_mut().push(p.to_owned());
            None
        };
        assert_eq!(
            restore_eaten_dot_separators_via("/net/fileserver/share.x/a.png", &local),
            None
        );
        assert_eq!(*asked.borrow(), ["/net"]);
    }

    #[test]
    fn skips_executables() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().to_string();
        fs::write(dir.path().join("tool.exe"), "x").unwrap();
        let line = "run ./tool.exe now".to_string();
        let click = click_at(&line, "tool.exe", 1);
        assert!(resolve_path_at(line, Some(cwd), click).is_none());
    }

    #[test]
    fn resolves_path_hugged_by_parens() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("terminal.rs");
        fs::write(&file, "x").unwrap();
        let abs = file.to_string_lossy().to_string();
        // Claude Code tool-call rendering: `Read(C:\…\terminal.rs)`.
        let line = format!("Read({abs})");
        let click = click_at(&line, "terminal.rs", 3);
        let r = resolve_path_at(line.clone(), None, click).expect("should resolve");
        assert_eq!(r.abs_path, abs);
        let chars: Vec<char> = line.chars().collect();
        let extent: String = chars[r.start..r.end].iter().collect();
        assert_eq!(extent, abs); // parens excluded from the highlight
    }

    #[test]
    fn resolves_path_containing_parens() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("Program Files (x86)").join("App");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("readme.txt");
        fs::write(&file, "x").unwrap();
        let abs = file.to_string_lossy().to_string();
        let line = format!("see {abs} now");
        let click = click_at(&line, "readme.txt", 2);
        let r = resolve_path_at(line, None, click).expect("should resolve");
        assert_eq!(r.abs_path, abs);
    }

    #[test]
    fn resolves_parenthesized_path_with_line_col() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().to_string();
        let nested = dir.path().join("src");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("App.tsx"), "x").unwrap();
        let line = "error at (src/App.tsx:42:5)".to_string();
        let click = click_at(&line, "App.tsx", 1);
        let r = resolve_path_at(line, Some(cwd), click).expect("should resolve");
        assert_eq!(r.line, Some(42));
        assert_eq!(r.col, Some(5));
        assert!(r.abs_path.ends_with("App.tsx"));
    }

    #[test]
    fn expands_leading_tilde_to_home() {
        let home = dirs::home_dir().expect("home dir");
        let home_str = home.to_string_lossy();
        let home_trimmed = home_str.trim_end_matches(['/', '\\']);
        // The `~` wins over a cwd join, even though it isn't classically absolute.
        assert_eq!(
            resolve_against_cwd("~/Desktop/report.md", Some("/some/cwd")),
            format!("{home_trimmed}/Desktop/report.md")
        );
        assert_eq!(
            resolve_against_cwd("~\\Desktop\\report.md", Some("/some/cwd")),
            format!("{home_trimmed}\\Desktop\\report.md")
        );
        assert_eq!(resolve_against_cwd("~", None), home_trimmed.to_string());
        // A `~` not at the start, or `~name`, is left untouched (joined to cwd).
        assert_eq!(resolve_against_cwd("~user/x", Some("/cwd")), "/cwd/~user/x");
    }

    #[test]
    fn resolves_tilde_home_path() {
        let home = dirs::home_dir().expect("home dir");
        let name = "arkadia_tilde_click_test.txt";
        let file = home.join(name);
        fs::write(&file, "x").unwrap();
        let line = format!("open ~/{name} please");
        let click = click_at(&line, name, 1);
        let r = resolve_path_at(line, None, click);
        fs::remove_file(&file).ok();
        let r = r.expect("should resolve ~ path");
        // Compare as paths so a mixed `/` vs `\` separator doesn't fail on Windows.
        assert_eq!(std::path::Path::new(&r.abs_path), file.as_path());
    }

    #[test]
    fn resolves_path_whose_dot_dir_separator_was_eaten_by_markdown() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("repo").join(".screenshots");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("video_v1.mp4");
        fs::write(&file, "x").unwrap();
        // `\.screenshots` rendered as Markdown loses its backslash.
        let shown = file
            .to_string_lossy()
            .replace("repo\\.screenshots", "repo.screenshots");
        let line = format!("  {shown}");
        let click = click_at(&line, "video_v1", 2);
        let r = resolve_path_at(line, None, click).expect("should resolve");
        assert_eq!(std::path::Path::new(&r.abs_path), file.as_path());
    }

    #[test]
    fn prefers_existing_dotted_name_over_separator_repair() {
        let dir = tempfile::tempdir().unwrap();
        // Both `repo.screenshots\x.png` and `repo\.screenshots\x.png` exist.
        for parent in ["repo.screenshots", "repo\\.screenshots"] {
            let d = dir.path().join(parent);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("x.png"), "x").unwrap();
        }
        let literal = dir.path().join("repo.screenshots").join("x.png");
        let line = literal.to_string_lossy().to_string();
        let click = click_at(&line, "x.png", 1);
        let r = resolve_path_at(line, None, click).expect("should resolve");
        assert_eq!(std::path::Path::new(&r.abs_path), literal.as_path());
    }

    #[test]
    fn resolves_missing_text_file_to_create_excluding_prose() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("cles-anthropic.txt");
        let abs = file.to_string_lossy().to_string();
        let line = format!("Les coller dans {abs} sous la forme revente=…");
        let click = click_at(&line, "cles-anthropic", 2);
        let r = resolve_missing_path_at(&line, click).expect("should resolve");
        assert_eq!(r.abs_path, abs);
        let chars: Vec<char> = line.chars().collect();
        let extent: String = chars[r.start..r.end].iter().collect();
        assert_eq!(extent, abs);
    }

    #[test]
    fn missing_file_needs_existing_folder_text_ext_and_absolute_path() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let sep = std::path::MAIN_SEPARATOR;
        for (line, needle) in [
            (format!("in {root}{sep}nope{sep}keys.txt now"), "keys.txt"),
            (format!("in {root}{sep}shot.png now"), "shot.png"),
            ("in notes/keys.txt now".to_string(), "keys.txt"),
        ] {
            let click = click_at(&line, needle, 1);
            assert!(resolve_missing_path_at(&line, click).is_none(), "{line}");
        }
    }

    #[test]
    fn strips_line_col_suffix() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().to_string();
        let nested = dir.path().join("src");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("App.tsx"), "x").unwrap();
        let line = "at src/App.tsx:42:5 there".to_string();
        let click = click_at(&line, "App.tsx", 1);
        let r = resolve_path_at(line, Some(cwd), click).expect("should resolve");
        assert_eq!(r.line, Some(42));
        assert_eq!(r.col, Some(5));
        assert!(r.abs_path.ends_with("App.tsx"));
    }
}
