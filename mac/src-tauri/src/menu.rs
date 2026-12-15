//! The macOS menu bar, in French: the standard items (Cmd+Q, Cmd+W, the Edit
//! shortcuts the page needs for copy and paste) plus reload and zoom.

use std::sync::Mutex;

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Runtime, Wry};

use crate::MAIN;

const RELOAD: &str = "reload";
const ZOOM_IN: &str = "zoom-in";
const ZOOM_OUT: &str = "zoom-out";
const ZOOM_RESET: &str = "zoom-reset";

/// Safari's zoom steps.
const ZOOM_STEPS: [f64; 13] = [
    0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0,
];

/// The page zoom of the main window (WebKit keeps it across navigations).
pub struct Zoom(pub Mutex<f64>);

impl Default for Zoom {
    fn default() -> Self {
        Self(Mutex::new(1.0))
    }
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let name = app.package_info().name.clone();
    let sep = || PredefinedMenuItem::separator(app);

    let app_menu = Submenu::with_items(
        app,
        &name,
        true,
        &[
            &PredefinedMenuItem::about(app, Some(&format!("À propos d'{name}")), None)?,
            &sep()?,
            &PredefinedMenuItem::services(app, Some("Services"))?,
            &sep()?,
            &PredefinedMenuItem::hide(app, Some(&format!("Masquer {name}")))?,
            &PredefinedMenuItem::hide_others(app, Some("Masquer les autres"))?,
            &PredefinedMenuItem::show_all(app, Some("Tout afficher"))?,
            &sep()?,
            &PredefinedMenuItem::quit(app, Some(&format!("Quitter {name}")))?,
        ],
    )?;
    let file_menu = Submenu::with_items(
        app,
        "Fichier",
        true,
        // Closing the window quits the app (see `main`), as Swift Quit does
        // for the other apps of this Mac.
        &[&PredefinedMenuItem::close_window(
            app,
            Some("Fermer la fenêtre"),
        )?],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Édition",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("Annuler"))?,
            &PredefinedMenuItem::redo(app, Some("Rétablir"))?,
            &sep()?,
            &PredefinedMenuItem::cut(app, Some("Couper"))?,
            &PredefinedMenuItem::copy(app, Some("Copier"))?,
            &PredefinedMenuItem::paste(app, Some("Coller"))?,
            &PredefinedMenuItem::select_all(app, Some("Tout sélectionner"))?,
        ],
    )?;
    let view_menu = Submenu::with_items(
        app,
        "Présentation",
        true,
        &[
            &MenuItem::with_id(app, RELOAD, "Recharger la page", true, Some("CmdOrCtrl+R"))?,
            &sep()?,
            &MenuItem::with_id(app, ZOOM_RESET, "Taille réelle", true, Some("CmdOrCtrl+0"))?,
            &MenuItem::with_id(app, ZOOM_IN, "Zoom avant", true, Some("CmdOrCtrl+="))?,
            &MenuItem::with_id(app, ZOOM_OUT, "Zoom arrière", true, Some("CmdOrCtrl+-"))?,
            &sep()?,
            &PredefinedMenuItem::fullscreen(app, Some("Plein écran"))?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        "Fenêtre",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("Placer dans le Dock"))?,
            &PredefinedMenuItem::maximize(app, Some("Agrandir"))?,
        ],
    )?;
    Menu::with_items(
        app,
        &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu],
    )
}

pub fn on_event(app: &AppHandle<Wry>, event: MenuEvent) {
    let Some(webview) = app.get_webview_window(MAIN) else {
        return;
    };
    let id = event.id().as_ref();
    if id == RELOAD {
        // Through the start page, which checks that pc1 answers first: a
        // plain reload with pc1 down would leave a blank window.
        if let Err(e) = webview.navigate(crate::start_url()) {
            eprintln!("[arkadia-mac] reload: {e}");
        }
        return;
    }
    let zoom = app.state::<Zoom>();
    let mut level = zoom.0.lock().unwrap_or_else(|e| e.into_inner());
    let next = match id {
        ZOOM_IN => step(*level, true),
        ZOOM_OUT => step(*level, false),
        ZOOM_RESET => 1.0,
        _ => return,
    };
    match webview.set_zoom(next) {
        Ok(()) => *level = next,
        Err(e) => eprintln!("[arkadia-mac] zoom: {e}"),
    }
}

/// The next zoom step up or down from `level`, clamped to the ends.
fn step(level: f64, up: bool) -> f64 {
    const EPS: f64 = 1e-6;
    if up {
        ZOOM_STEPS
            .iter()
            .copied()
            .find(|s| *s > level + EPS)
            .unwrap_or(ZOOM_STEPS[ZOOM_STEPS.len() - 1])
    } else {
        ZOOM_STEPS
            .iter()
            .rev()
            .copied()
            .find(|s| *s < level - EPS)
            .unwrap_or(ZOOM_STEPS[0])
    }
}

#[cfg(test)]
mod tests {
    use super::step;

    #[test]
    fn zoom_steps_move_and_clamp() {
        assert_eq!(step(1.0, true), 1.1);
        assert_eq!(step(1.0, false), 0.9);
        assert_eq!(step(3.0, true), 3.0);
        assert_eq!(step(0.5, false), 0.5);
        // A level between two steps goes to the next one each way.
        assert_eq!(step(1.2, true), 1.25);
        assert_eq!(step(1.2, false), 1.1);
    }
}
