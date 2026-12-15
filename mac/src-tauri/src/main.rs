//! Arkadia on the Mac: a shell around pc1's client page.
//!
//! Touch ID first, nothing on screen before it. Then one window that opens
//! the start page (`ui/`), which checks that pc1 answers and loads
//! `client.html` from pc1's remote server, or says pc1 is down and retries.
//!
//! The pages get no command from this app: none is registered and no
//! capability exists, so a page (pc1's or any other) reaches nothing here.
//! The plugins' commands are refused without a capability that lists them.

mod auth;
mod menu;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::webview::NewWindowResponse;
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

/// The start page in the app's own assets (`tauri://localhost` on macOS).
pub fn start_url() -> Url {
    Url::parse("tauri://localhost/index.html").expect("static URL")
}

fn main() {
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
        .menu(menu::build)
        .on_menu_event(menu::on_event)
        .on_window_event(|window, event| {
            // Closing the window quits, as the red button does in every app
            // of this Mac (Swift Quit): nothing stays behind in the Dock.
            if window.label() == MAIN && matches!(event, WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
        })
        .setup(|app| {
            ask_in_background(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Arkadia")
        .run(|app, event| {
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
            }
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
