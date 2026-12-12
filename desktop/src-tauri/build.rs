fn main() {
    // app commands: set_unread for the server page, get/connect_server for the loader
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["set_unread", "get_server", "connect_server"])),
    )
    .expect("tauri build");
}
