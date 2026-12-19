// save_gateway 进 ACL：只有 capabilities/setup.json 里给了的（本地首次运行页）才能调。
fn main() {
    let app = tauri_build::AppManifest::new().commands(&["save_gateway"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(app)).expect("tauri-build");
}
