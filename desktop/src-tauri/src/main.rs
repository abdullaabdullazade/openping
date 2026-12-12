// OpenPing desktop: a native window around your organization's OpenPing server.
// The UI is served by the server (always up to date); this shell adds a
// tray icon, native notifications, single-instance and taskbar flashing.
// It starts on a bundled loader page (dist/index.html) that waits for the
// server and lets the user pick a server URL, so a down or wrong server
// never leaves the window on the browser's raw "can't reach this page".

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{
    ipc::CapabilityBuilder,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::PageLoadEvent,
    AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;

mod badge;

const DEFAULT_URL: &str = "http://localhost:4100";

/// The bundled loader page (dist/index.html) as the webview sees it.
fn loader_url(query: &str) -> Url {
    #[cfg(target_os = "windows")]
    let base = "http://tauri.localhost/index.html";
    #[cfg(not(target_os = "windows"))]
    let base = "tauri://localhost/index.html";
    format!("{base}{query}").parse().expect("loader url")
}

/// Where the user's own choice of server is kept.
fn settings_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    Some(app.path().app_config_dir().ok()?.join("server.json"))
}

fn read_url(path: std::path::PathBuf) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    v["url"].as_str().map(String::from)
}

/// Server URL, first match wins: OPENPING_URL env var, the server the user
/// picked on the loader page, `openping.json` next to the exe (rolled out by
/// IT: `{ "url": "https://chat.acmecorp.local" }`), else localhost.
fn server_url(app: &AppHandle) -> (Url, &'static str) {
    let pick = std::env::var("OPENPING_URL")
        .ok()
        .map(|u| (u, "env"))
        .or_else(|| settings_path(app).and_then(read_url).map(|u| (u, "user")))
        .or_else(|| {
            let exe = std::env::current_exe().ok()?.with_file_name("openping.json");
            read_url(exe).map(|u| (u, "it"))
        });
    match pick.and_then(|(u, src)| parse_server(&u).ok().map(|u| (u, src))) {
        Some(found) => found,
        None => (DEFAULT_URL.parse().unwrap(), "default"),
    }
}

/// Accepts "chat.acmecorp.local" or a full URL; only http(s) servers.
fn parse_server(raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    let full = if raw.contains("://") { raw.to_string() } else { format!("https://{raw}") };
    let url: Url = full.parse().map_err(|_| "Not a valid address".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Use an http:// or https:// address".into());
    }
    Ok(url)
}

/// Is the server up and answering (not just listening)? GET /api/health:
/// anything below 500 counts (a proxy in front may 404 it); 5xx, timeouts
/// and refused connections don't. 4 s timeout.
fn reachable(url: &Url) -> bool {
    let Ok(health) = url.join("/api/health") else { return false };
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(std::time::Duration::from_secs(4)))
        .http_status_as_error(false)
        .build()
        .into();
    match agent.get(health.as_str()).call() {
        Ok(res) => res.status().as_u16() < 500,
        Err(_) => false,
    }
}

/// Origin the window is currently allowed to show (changes when the user
/// picks another server).
static SERVER_ORIGIN: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

fn server_origin() -> String {
    SERVER_ORIGIN.lock().unwrap().clone()
}

#[derive(serde::Serialize)]
struct ServerInfo {
    url: String,
    source: &'static str,
}

/// Loader page: which server will we connect to?
#[tauri::command]
fn get_server(app: AppHandle) -> ServerInfo {
    let (url, source) = server_url(&app);
    ServerInfo { url: url.to_string(), source }
}

/// Loader page: try the server; on success open it in the window.
/// `save` remembers a server the user typed in; `back` is the page to return
/// to after an outage (only if it's on the same server).
#[tauri::command]
async fn connect_server(app: AppHandle, url: String, save: bool, back: Option<String>) -> Result<(), String> {
    let url = parse_server(&url)?;
    let probe = url.clone();
    let up = tauri::async_runtime::spawn_blocking(move || reachable(&probe)).await.unwrap_or(false);
    if !up {
        return Err(format!("Can't reach {}", url.origin().ascii_serialization()));
    }
    if save {
        let path = settings_path(&app).ok_or("No settings folder")?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, serde_json::json!({ "url": url.as_str() }).to_string()).map_err(|e| e.to_string())?;
    }
    let target = back
        .and_then(|b| b.parse::<Url>().ok())
        .filter(|b| b.origin() == url.origin())
        .unwrap_or(url);
    open_server(&app, target).map_err(|e| e.to_string())
}

/// Point the window (and the native-API capability) at the server.
fn open_server(app: &AppHandle, url: Url) -> tauri::Result<()> {
    let origin = url.origin().ascii_serialization();
    let mut cur = SERVER_ORIGIN.lock().unwrap();
    if *cur != origin {
        // Only the configured server may call native APIs, and only these.
        app.add_capability(
            CapabilityBuilder::new(format!("openping-server-{origin}"))
                .remote(format!("{origin}/*"))
                .window("main")
                .permission("notification:default")
                .permission("core:window:allow-request-user-attention")
                // "(3) #general - Acmecorp" in the title bar / taskbar
                .permission("core:window:allow-set-title")
                // taskbar badge: red mention count / unread dot
                .permission("allow-set-unread"),
        )?;
        *cur = origin;
    }
    drop(cur);
    if let Some(w) = app.get_webview_window("main") {
        w.navigate(url)?;
    }
    Ok(())
}

/// Back to the loader page (server went away, or "Change server…").
fn show_loader(app: &AppHandle, query: &str) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.navigate(loader_url(query));
    }
}

/// The loader in "reconnecting" mode, returning to `back` once the server answers.
fn show_offline(app: &AppHandle, back: &Url) {
    let mut url = loader_url("");
    url.query_pairs_mut().append_pair("offline", "1").append_pair("back", back.as_str());
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.navigate(url);
    }
}

/// Runs in every page the window shows. A bare server error (Next.js or a
/// proxy answering "Internal Server Error" / "Bad Gateway" … while the server
/// restarts) is never shown to people: go to the loader, which retries and
/// comes back to the same page. Real app pages always load /_next scripts.
const ERROR_PAGE_GUARD: &str = r#"(function () {
  var loader = "__LOADER__";
  if (location.href.indexOf(loader) === 0 || window.top !== window) return;
  function check() {
    if (document.querySelector('script[src*="/_next/"]')) return;
    var text = ((document.body && document.body.innerText) || "").trim();
    if (text.length < 400 && /^(internal server error|bad gateway|service unavailable|gateway time-?out|5\d\d\b|an error occurred|error)/i.test(text)) {
      location.replace(loader + "?offline=1&back=" + encodeURIComponent(location.href));
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", check);
  else check();
})();"#;

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    fit_webview(app);
}

static FIT_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Snap layouts, monitor/DPI changes and maximize animations send several
/// size/move events; fit again once the window has been still for a moment.
fn refit_when_settled(app: AppHandle) {
    use std::sync::atomic::Ordering;
    let gen = FIT_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(250));
        if FIT_GEN.load(Ordering::SeqCst) == gen {
            fit_webview(&app);
        }
    });
}

/// WebView2 sometimes keeps stale bounds after maximize / restore from tray /
/// DPI change, leaving a white band and cutting off the bottom. Pin the webview
/// to the window's full client area.
fn fit_webview(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    let Ok(size) = w.inner_size() else { return };
    let webview: &tauri::Webview = w.as_ref();
    let _ = webview.set_bounds(tauri::Rect {
        position: tauri::PhysicalPosition::new(0, 0).into(),
        size: size.into(),
    });
}

/// Called by the page whenever unread counts change: taskbar badge + tray tooltip.
#[tauri::command]
fn set_unread(app: AppHandle, mentions: u32, unread: bool) {
    #[cfg(target_os = "windows")]
    if let Some(w) = app.get_webview_window("main") {
        let icon = badge::render(mentions, unread)
            .map(|px| tauri::image::Image::new_owned(px, badge::SIZE, badge::SIZE));
        let _ = w.set_overlay_icon(icon);
    }
    // macOS / Linux: dock / launcher count
    #[cfg(not(target_os = "windows"))]
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_badge_count((mentions > 0).then_some(mentions as i64));
    }
    if let Some(tray) = app.tray_by_id("tray") {
        let tip = match (mentions, unread) {
            (0, false) => "OpenPing".to_string(),
            (0, true) => "OpenPing — new messages".to_string(),
            (1, _) => "OpenPing — 1 mention".to_string(),
            (n, _) => format!("OpenPing — {n} mentions"),
        };
        let _ = tray.set_tooltip(Some(tip));
    }
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![set_unread, get_server, connect_server])
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // The loader page may only ask which server to use and connect.
            app.add_capability(
                CapabilityBuilder::new("loader")
                    .local(true)
                    .window("main")
                    .permission("allow-get-server")
                    .permission("allow-connect-server"),
            )?;

            let handle = app.handle().clone();
            let loader_origin = loader_url("").origin().ascii_serialization();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("OpenPing")
                .inner_size(1280.0, 820.0)
                .min_inner_size(820.0, 520.0)
                .background_color(tauri::window::Color(0x3f, 0x0e, 0x40, 0xff))
                // Tauri's defaults plus: no swipe-to-go-back (it slid in a white page),
                // and sound without a click first, so calls ring even when
                // OpenPing was started in the tray
                .additional_browser_args(
                    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,OverscrollHistoryNavigation --autoplay-policy=no-user-gesture-required",
                )
                // Stay on the org's server (or our loader); other links open
                // in the default browser.
                .on_navigation(move |u| {
                    let origin = u.origin().ascii_serialization();
                    if origin == server_origin() || origin == loader_origin {
                        return true;
                    }
                    if matches!(u.scheme(), "http" | "https" | "mailto") {
                        let _ = handle.opener().open_url(u.as_str(), None::<&str>);
                    }
                    false
                })
                // A server page that fails to load (server stopped, network
                // gone) would show WebView2's error page: go back to the loader,
                // which retries on its own.
                .initialization_script(ERROR_PAGE_GUARD.replace("__LOADER__", loader_url("").as_str()))
                .on_page_load(|w, payload| {
                    if payload.event() != PageLoadEvent::Finished
                        || payload.url().origin().ascii_serialization() != server_origin()
                    {
                        return;
                    }
                    let url = payload.url().clone();
                    let app = w.app_handle().clone();
                    std::thread::spawn(move || {
                        if !reachable(&url) {
                            show_offline(&app, &url);
                        }
                    });
                })
                .build()?;

            let open = MenuItem::with_id(app, "open", "Open OpenPing", true, None::<&str>)?;
            let change = MenuItem::with_id(app, "server", "Change server…", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            TrayIconBuilder::with_id("tray")
                .icon(app.default_window_icon().cloned().expect("icon"))
                .tooltip("OpenPing")
                .menu(&Menu::with_items(app, &[&open, &change, &quit])?)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id().as_ref() {
                    "open" => show_main(app),
                    "server" => {
                        show_main(app);
                        show_loader(app, "?edit=1");
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        // Closing the window keeps OpenPing running in the tray (like Slack).
        .on_window_event(|w, e| match e {
            WindowEvent::CloseRequested { api, .. } => {
                let _ = w.hide();
                api.prevent_close();
            }
            WindowEvent::Resized(_)
            | WindowEvent::Moved(_)
            | WindowEvent::ScaleFactorChanged { .. }
            | WindowEvent::Focused(true) => {
                fit_webview(w.app_handle());
                refit_when_settled(w.app_handle().clone());
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running OpenPing");
}
