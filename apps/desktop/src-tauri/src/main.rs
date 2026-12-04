//! The Desktop App: a window around the Daemon's UI. It starts the Daemon (or uses one this user
//! already runs), and stops the Daemon it started when the window closes.

mod daemon;
mod http;
mod path_env;
mod ports;

use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::time::Duration;

use tauri::window::Color;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};

const MAIN: &str = "main";
/// How long quitting waits for the Daemon to stop before giving up on it.
const QUIT_WAIT: Duration = Duration::from_secs(8);

/// Stops the Daemon this app started, once it has started.
#[derive(Default)]
struct Lifecycle(Mutex<Option<Sender<Sender<()>>>>);

/// The loading page's URL, kept so an error can be shown even after the window left it.
struct LoadingPage(Url);

fn main() {
    let port = daemon::port_from_env(std::env::var("EPU_CHAIN_PORT").ok().as_deref());
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window(MAIN) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .manage(Lifecycle::default())
        .setup(move |app| {
            let window = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
                .title("EPU Chain Agent")
                .inner_size(1280.0, 820.0)
                .min_inner_size(960.0, 640.0)
                .background_color(Color(17, 17, 17, 255))
                .build()?;
            app.manage(LoadingPage(window.url()?));

            let handle = app.handle().clone();
            match port {
                Err(e) => show_error(&handle, &e),
                Ok(port) => {
                    let assets = app.path().resource_dir()?.join("app");
                    // This thread lives as long as the Daemon it starts: the Daemon gets SIGTERM
                    // when its spawning thread ends.
                    std::thread::Builder::new()
                        .name("daemon".into())
                        .spawn(move || run_daemon(handle, assets, port))?;
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the desktop app could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            let stop = app
                .state::<Lifecycle>()
                .0
                .lock()
                .ok()
                .and_then(|mut s| s.take());
            if let Some(stop) = stop {
                let (ack, done) = mpsc::channel();
                if stop.send(ack).is_ok() {
                    let _ = done.recv_timeout(QUIT_WAIT);
                }
            }
        }
    });
}

fn run_daemon(app: AppHandle, assets: PathBuf, port: u16) {
    match daemon::start(&assets, port) {
        Err(e) => show_error(&app, &e),
        Ok(daemon::Started::Attached) => open_ui(&app, port),
        Ok(daemon::Started::Owned(owned)) => {
            let (stop, requests) = mpsc::channel();
            if let Ok(mut slot) = app.state::<Lifecycle>().0.lock() {
                *slot = Some(stop);
            }
            open_ui(&app, port);
            if let Some(e) = owned.supervise(requests) {
                show_error(&app, &e);
            }
        }
    }
}

fn open_ui(app: &AppHandle, port: u16) {
    if let (Some(window), Ok(url)) = (
        app.get_webview_window(MAIN),
        Url::parse(&format!("http://127.0.0.1:{port}/")),
    ) {
        let _ = window.navigate(url);
    }
}

/// Show the error on the loading page, passed in the URL fragment.
fn show_error(app: &AppHandle, e: &daemon::StartError) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    let mut url = app.state::<LoadingPage>().0.clone();
    let fragment = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("error", &e.to_json().to_string())
        .finish();
    url.set_fragment(Some(&fragment));
    let _ = window.navigate(url);
}
