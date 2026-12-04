//! The Desktop App: a window around the Daemon's UI.

// Used by the Daemon lifecycle, which comes next.
#![allow(dead_code)]

mod http;
mod path_env;
mod ports;

use tauri::window::Color;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

const MAIN: &str = "main";

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window(MAIN) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
                .title("EPU Chain Agent")
                .inner_size(1280.0, 820.0)
                .min_inner_size(960.0, 640.0)
                .background_color(Color(17, 17, 17, 255))
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the desktop app could not start");
}
