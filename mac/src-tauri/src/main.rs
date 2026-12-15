//! Arkadia on the Mac: a shell around pc1's client page.
//!
//! Touch ID first, nothing on screen before it. Then one window that opens
//! the start page (`ui/`), which checks that pc1 answers and loads
//! `client.html` from pc1's remote server, or says pc1 is down and retries.
//!
//! pc1's page, and no other, reaches the app's commands: a native
//! notification and the Dock badge (`notify`), the Mac's dictation
//! (`voice`), Claude's own Chrome (`claude_chrome`) and its live view
//! (`chrome_view`), opened by
//! `capabilities/pc1.json` alone. Its terminals may also run on the Mac
//! itself (`sessions`), drawn by pc1's emulator, included from `src-tauri`.
//! The app tells it whether Alexis is at the Mac (`presence`). The start
//! page and any other page reach nothing; the plugins' commands are refused
//! without a capability that lists them, and none does.

mod auth;
mod cdp;
mod chrome_view;
mod claude_chrome;
mod menu;
mod notify;
mod presence;
mod sessions;
mod voice;

// pc1's terminal emulator and its frames, shared with pc1 rather than copied
// (`build-install.sh` copies them next to `mac/` in the build folder). Only
// part of the emulator serves here.
#[allow(dead_code)]
#[path = "../../../src-tauri/src/render_payload.rs"]
mod render_payload;
#[allow(dead_code)]
#[path = "../../../src-tauri/src/terminal_state.rs"]
mod terminal_state;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;

use tauri::{
    AppHandle, Manager, RunEvent, Theme, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_window_state::StateFlags;

use auth::Outcome;

/// The only window.
pub const MAIN: &str = "main";

/// Whether a Touch ID request is under way or has opened the window.
#[derive(Default)]
struct Gate(AtomicBool);

/// Completes the system sheet's sentence (« Arkadia » … ).
const TOUCH_ID_REASON: &str = "voir vos sessions de pc1";

/// Tells pc1's page, before its own scripts run, that it is inside the
/// Mac app (`window.__ARKADIA_MAC_SHELL__`).
fn shell_marker_script() -> String {
    format!(
        "if (location.origin === {origin:?}) {{ window.__ARKADIA_MAC_SHELL__ = Object.freeze({{ version: 1 }}); }}",
        origin = notify::PC1_ORIGIN
    )
}

/// The start page in the app's own assets (`tauri://localhost` on macOS).
pub fn start_url() -> Url {
    Url::parse("tauri://localhost/index.html").expect("static URL")
}

fn main() {
    // Started by the hidden `claude` as its prompt hook (`voice`): keep the
    // dictation and block it, no window.
    if let Some(dir) = voice::capture_dir_arg() {
        voice::capture(&dir);
        return;
    }
    // Started by `claude_chrome` to read an extension's storage apart.
    if let Some(store) = claude_chrome::read_arg() {
        claude_chrome::run_child(&store);
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                // Not VISIBLE: the window shows itself once placed (`open_main`).
                .with_state_flags(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                )
                .build(),
        )
        .manage(menu::Zoom::default())
        .manage(Gate::default())
        .manage(voice::Voice::default())
        .manage(sessions::Terms::default())
        .menu(menu::build)
        .on_menu_event(menu::on_event)
        .invoke_handler(tauri::generate_handler![
            notify::mac_notify,
            notify::mac_set_badge,
            voice::mac_voice_pane,
            voice::mac_voice_keys,
            voice::mac_voice_screen,
            voice::mac_voice_take,
            voice::mac_voice_close,
            claude_chrome::mac_chrome_profiles,
            claude_chrome::mac_chrome_start,
            claude_chrome::mac_chrome_setup,
            chrome_view::mac_chrome_view_open,
            chrome_view::mac_chrome_view_resize,
            chrome_view::mac_chrome_view_select,
            chrome_view::mac_chrome_view_close_tab,
            chrome_view::mac_chrome_view_navigate,
            chrome_view::mac_chrome_view_history,
            chrome_view::mac_chrome_view_input,
            chrome_view::mac_chrome_view_show_window,
            chrome_view::mac_chrome_view_close,
            sessions::mac_term_spawn,
            sessions::mac_term_input,
            sessions::mac_term_resize,
            sessions::mac_term_scroll,
            sessions::mac_term_close,
            sessions::mac_term_set_shown,
            sessions::mac_term_list,
            sessions::mac_term_frame
        ])
        .on_window_event(|window, event| {
            // Closing the window quits, as the red button does in every app
            // of this Mac (Swift Quit): nothing stays behind in the Dock.
            if window.label() == MAIN && matches!(event, WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
        })
        .setup(|app| {
            notify::init(app.handle());
            presence::start(app.handle());
            ask_in_background(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Arkadia")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                chrome_view::close_all();
                return;
            }
            // The Dock icon clicked, or the app opened again, after the
            // system cut the sheet short (`Outcome::Interrupted`): ask again.
            // With the window up, the icon brings it back from the Dock.
            if let RunEvent::Reopen { .. } = event {
                match app.get_webview_window(MAIN) {
                    Some(window) => {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                    None => ask_in_background(app),
                }
            }
        });
}

/// Starts a Touch ID request, unless one is under way or has succeeded.
fn ask_in_background(app: &AppHandle) {
    if app.get_webview_window(MAIN).is_some() || app.state::<Gate>().0.swap(true, Ordering::SeqCst)
    {
        return;
    }
    let app = app.clone();
    // The sheet needs the main run loop: wait for it elsewhere.
    std::thread::spawn(move || unlock(&app));
}

/// Touch ID, then the window. A cancel quits; a failure says why, then
/// quits. Cut short by the system (screen locked, app not in front): the app
/// stays in the Dock, windowless, and asks again when it is reopened.
fn unlock(app: &AppHandle) {
    match authenticate() {
        Outcome::Granted => {
            if let Err(e) = open_main(app) {
                fatal(
                    app,
                    &format!("La fenêtre d'Arkadia n'a pas pu s'ouvrir : {e}"),
                );
                return;
            }
            notify::ask_permission();
        }
        Outcome::Cancelled(code) => {
            eprintln!("[arkadia-mac] Touch ID cancelled (LAError {code}): quitting");
            app.exit(0);
        }
        Outcome::Interrupted => {
            eprintln!("[arkadia-mac] Touch ID cut short by the system: asking again on reopen");
            app.state::<Gate>().0.store(false, Ordering::SeqCst);
        }
        Outcome::Failed(why) => {
            fatal(app, &format!("Touch ID n'a pas pu vous identifier : {why}"));
        }
    }
}

fn authenticate() -> Outcome {
    // A debug build started over SSH, screen locked, cannot answer the
    // sheet: it may skip it. A release build always asks.
    #[cfg(debug_assertions)]
    if std::env::var_os("ARKADIA_MAC_SKIP_TOUCH_ID").is_some() {
        return Outcome::Granted;
    }
    auth::ask(TOUCH_ID_REASON)
}

fn fatal(app: &AppHandle, message: &str) {
    eprintln!("[arkadia-mac] {message}");
    app.dialog()
        .message(message)
        .title("Arkadia")
        .kind(MessageDialogKind::Error)
        .blocking_show();
    app.exit(1);
}

fn open_main(app: &AppHandle) -> tauri::Result<()> {
    let window = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
        .title("Arkadia")
        .inner_size(1400.0, 900.0)
        .min_inner_size(800.0, 500.0)
        // The page is dark: so are the title bar and the first frame.
        .theme(Some(Theme::Dark))
        .background_color(Color(10, 10, 10, 255))
        .visible(false)
        .initialization_script(shell_marker_script())
        // HTML5 drag and drop reaches the page (files dropped on a pane).
        .disable_drag_drop_handler()
        // A file the page does not take would be loaded in its place. Only
        // `file:` is refused, with no list of allowed origins: the check
        // sees iframes too, which load others (`about:srcdoc`, `blob:`,
        // artifacts), and a list would break them.
        .on_navigation(|url| url.scheme() != "file")
        .on_page_load(|_window, payload| {
            // The page that opened the Chrome views is gone.
            if payload.event() == PageLoadEvent::Started {
                chrome_view::close_all();
                sessions::page_loading();
            }
            if payload.event() == PageLoadEvent::Finished && notify::is_pc1(payload.url()) {
                presence::page_loaded();
                sessions::page_loaded();
            }
        })
        .on_new_window(|url, _features| {
            open_in_browser(&url);
            NewWindowResponse::Deny
        })
        .build()?;
    // The window-state plugin has put back its size and place: show it now.
    window.show()?;
    window.set_focus()?;
    Ok(())
}

/// A link the page opens in a new window goes to the default browser.
fn open_in_browser(url: &Url) {
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    let url = url.to_string();
    // Waited for on a thread of its own, so `open` leaves no zombie.
    std::thread::spawn(move || {
        if let Err(e) = std::process::Command::new("/usr/bin/open")
            .arg(&url)
            .status()
        {
            eprintln!("[arkadia-mac] open {url}: {e}");
        }
    });
}
