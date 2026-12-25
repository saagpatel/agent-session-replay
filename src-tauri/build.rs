fn main() {
    // Naming the commands here means a window may only call them when its capability says so.
    let manifest = tauri_build::AppManifest::new().commands(&["choose_project", "read_project"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).expect("failed to run the Tauri build script");
}
