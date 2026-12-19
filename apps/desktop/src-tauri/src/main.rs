// 桌面壳：一个窗口装网关控制台（远程页面，没有任何 IPC），托盘「打开 / 更换网关 / 退出」。
// 没存过网关地址时窗口先开本地首次运行页（ui/），存到 app 配置目录的 gateway.json。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::{fs, path::PathBuf};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

fn config_file(app: &AppHandle) -> PathBuf {
    app.path().app_config_dir().expect("app config dir").join("gateway.json")
}

fn saved_gateway(app: &AppHandle) -> Option<Url> {
    let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(config_file(app)).ok()?).ok()?;
    Url::parse(v["url"].as_str()?).ok()
}

/// 首次运行页填的网关地址（也可以直接贴配对链接 …/pair#码）：存下源（不存配对码），窗口转过去。
#[tauri::command]
fn save_gateway(app: AppHandle, window: WebviewWindow, url: String) -> Result<(), String> {
    let link = Url::parse(url.trim()).map_err(|_| "地址不对，要 http:// 或 https:// 开头".to_string())?;
    if !matches!(link.scheme(), "http" | "https") {
        return Err("只支持 http:// 或 https://".into());
    }
    let file = config_file(&app);
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(&file, serde_json::json!({ "url": link.origin().ascii_serialization() }).to_string()).map_err(|e| e.to_string())?;
    window.navigate(link).map_err(|e| e.to_string())
}

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![save_gateway])
        .setup(|app| {
            let url = saved_gateway(app.handle()).map_or(WebviewUrl::App("index.html".into()), WebviewUrl::External);
            WebviewWindowBuilder::new(app, "main", url).title("Retinuum").inner_size(1100.0, 760.0).build()?;
            let open = MenuItem::with_id(app, "open", "打开", true, None::<&str>)?;
            let reset = MenuItem::with_id(app, "reset", "更换网关", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&Menu::with_items(app, &[&open, &reset, &quit])?)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "open" => show(app),
                    "reset" => {
                        let _ = fs::remove_file(config_file(app));
                        app.restart();
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            Ok(())
        })
        // 关窗只是藏起来，托盘里还能打开；真退出走托盘「退出」
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("tauri")
        .run(|app, e| {
            #[cfg(target_os = "macos")]
            if let RunEvent::Reopen { .. } = e {
                show(app);
            }
            let _ = (app, e);
        });
}
