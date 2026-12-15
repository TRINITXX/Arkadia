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
        ]),
    ))
    .expect("failed to run tauri-build");
}
