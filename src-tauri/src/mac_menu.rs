//! The macOS menu bar, in French (the same one as the Mac shell app): the
//! standard items, with the Edit ones the page needs for Cmd+C / Cmd+V in text
//! fields. Every accelerator is a Cmd chord, so none of the app's Ctrl
//! shortcuts (nor its Cmd+F / Cmd+T, read by the page) is taken.

use tauri::menu::{Menu, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Runtime};

/// The name shown in the menus: the product name, never the lowercase package
/// name.
fn app_name(product_name: Option<&str>) -> String {
    match product_name {
        Some(n) if !n.trim().is_empty() => n.trim().to_string(),
        _ => "Arkadia".to_string(),
    }
}

fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let name = app_name(app.config().product_name.as_deref());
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
        &[&PredefinedMenuItem::fullscreen(app, Some("Plein écran"))?],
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
    // Empty: macOS adds its search field to the help menu of the app.
    let help_menu = Submenu::with_items(app, "Aide", true, &[])?;
    window_menu.set_as_windows_menu_for_nsapp()?;
    help_menu.set_as_help_menu_for_nsapp()?;
    Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &window_menu,
            &help_menu,
        ],
    )
}

/// Replaces Tauri's default (English) menu bar.
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    match build(app) {
        Ok(menu) => {
            if let Err(e) = app.set_menu(menu) {
                eprintln!("[arkadia] menu bar: {e}");
            }
        }
        Err(e) => eprintln!("[arkadia] menu bar: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::app_name;

    #[test]
    fn name_is_the_product_name_or_arkadia() {
        assert_eq!(app_name(Some("Arkadia")), "Arkadia");
        assert_eq!(app_name(Some("  Arkadia Lab ")), "Arkadia Lab");
        assert_eq!(app_name(Some("")), "Arkadia");
        assert_eq!(app_name(None), "Arkadia");
    }
}
