fn main() {
    // An app manifest puts the app's own commands under the ACL: without it,
    // Tauri lets any page in the app call them, whatever its origin. With
    // it, only a capability that lists a command opens it, and the only one
    // (`capabilities/pc1.json`) opens these to pc1's page alone.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "mac_notify",
            "mac_set_badge",
            "mac_voice_pane",
            "mac_voice_keys",
            "mac_voice_screen",
            "mac_voice_take",
            "mac_voice_close",
            "mac_chrome_profiles",
            "mac_chrome_start",
            "mac_chrome_setup",
            "mac_chrome_view_open",
            "mac_chrome_view_resize",
            "mac_chrome_view_select",
            "mac_chrome_view_close_tab",
            "mac_chrome_view_navigate",
            "mac_chrome_view_history",
            "mac_chrome_view_input",
            "mac_chrome_view_show_window",
            "mac_chrome_view_close",
            "mac_term_spawn",
            "mac_term_input",
            "mac_term_resize",
            "mac_term_scroll",
            "mac_term_close",
            "mac_term_set_shown",
            "mac_term_list",
            "mac_term_frame",
        ]),
    ))
    .expect("failed to run tauri-build");
}
