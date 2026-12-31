mod http_loopback;
mod server;

use crate::server::{
    read_factories_paused, resolve_port, resolve_repo_root, set_factories_paused, start_or_attach,
    ManagedChild, ServerState,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::Mutex;
use std::thread;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "honey-potter-tray";
const MENU_OPEN_ID: &str = "open-honey-potter";
const MENU_PAUSE_ALL_ID: &str = "pause-all-factories";
const MENU_QUIT_ID: &str = "quit-honey-potter";
const MAX_TRACKED_NOTIFICATIONS: usize = 200;

struct DesktopState {
    server_state: Mutex<ServerState>,
    managed_child: Mutex<Option<ManagedChild>>,
    pause_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    factories_paused: AtomicBool,
    next_notification_id: AtomicI32,
    notification_routes: Mutex<HashMap<i32, String>>,
}

impl DesktopState {
    fn new(port: u16) -> Self {
        Self {
            server_state: Mutex::new(ServerState::Starting { port }),
            managed_child: Mutex::new(None),
            pause_item: Mutex::new(None),
            factories_paused: AtomicBool::new(false),
            next_notification_id: AtomicI32::new(1),
            notification_routes: Mutex::new(HashMap::new()),
        }
    }

    fn set_server_state(&self, app: &AppHandle, next: ServerState) {
        if let Ok(mut guard) = self.server_state.lock() {
            *guard = next.clone();
        }
        let _ = app.emit("desktop:server-state", &next);
    }

    fn current_server_state(&self) -> ServerState {
        self.server_state
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| ServerState::Failed {
                message: "Desktop state lock poisoned.".to_string(),
                detail: None,
            })
    }

    fn set_factories_paused_ui(&self, paused: bool) {
        self.factories_paused.store(paused, Ordering::SeqCst);
        if let Ok(guard) = self.pause_item.lock() {
            if let Some(item) = guard.as_ref() {
                let _ = item.set_checked(paused);
            }
        }
    }

    fn stop_managed_server(&self) {
        if let Ok(mut guard) = self.managed_child.lock() {
            if let Some(mut child) = guard.take() {
                let pid = child.pid();
                eprintln!("[honey-potter-desktop] stopping managed server pid={pid}");
                child.stop();
            }
        }
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn sanitize_route(route: &str) -> String {
    if route.starts_with('/') && !route.starts_with("//") {
        route.to_string()
    } else {
        "/inbox".to_string()
    }
}

fn launch_server_async(app: AppHandle, port: u16) {
    let state = app.state::<DesktopState>();
    state.set_server_state(&app, ServerState::Starting { port });

    thread::spawn(move || {
        let (next_state, maybe_child) = start_or_attach(port);
        let desktop = app.state::<DesktopState>();
        if let Ok(mut guard) = desktop.managed_child.lock() {
            if let Some(mut previous) = guard.take() {
                previous.stop();
            }
            *guard = maybe_child;
        }
        eprintln!("[honey-potter-desktop] server state={next_state:?}");
        if let Some(ready_port) = next_state.ready_port() {
            if let Ok(paused) = read_factories_paused(ready_port) {
                desktop.set_factories_paused_ui(paused);
            }
        }
        desktop.set_server_state(&app, next_state);
    });
}

#[tauri::command]
fn desktop_server_state(state: tauri::State<'_, DesktopState>) -> ServerState {
    state.current_server_state()
}

#[tauri::command]
fn desktop_retry_server(app: AppHandle, state: tauri::State<'_, DesktopState>) -> ServerState {
    state.stop_managed_server();
    let port = resolve_port(resolve_repo_root().as_deref());
    launch_server_async(app, port);
    ServerState::Starting { port }
}

#[tauri::command]
fn desktop_set_badge_count(app: AppHandle, count: Option<i64>) -> Result<(), String> {
    let normalized = count.filter(|value| *value > 0);
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_badge_count(normalized)
            .map_err(|err| err.to_string())?;
        eprintln!("[honey-potter-desktop] badge={normalized:?}");
    }
    Ok(())
}

#[tauri::command]
fn desktop_notify(
    app: AppHandle,
    state: tauri::State<'_, DesktopState>,
    title: String,
    body: String,
    route: String,
) -> Result<(), String> {
    let safe_route = sanitize_route(&route);
    let id = state.next_notification_id.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut routes) = state.notification_routes.lock() {
        if routes.len() >= MAX_TRACKED_NOTIFICATIONS {
            let min_id = id.saturating_sub(MAX_TRACKED_NOTIFICATIONS as i32);
            routes.retain(|stored_id, _| *stored_id >= min_id);
        }
        routes.insert(id, safe_route.clone());
    }
    eprintln!("[honey-potter-desktop] notify id={id} route={safe_route} title={title}");
    app.notification()
        .builder()
        .id(id)
        .title(title)
        .body(body)
        .show()
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn desktop_set_factories_paused(state: tauri::State<'_, DesktopState>, paused: bool) {
    state.set_factories_paused_ui(paused);
}

fn toggle_pause_all(app: AppHandle) {
    thread::spawn(move || {
        let desktop = app.state::<DesktopState>();
        let Some(port) = desktop.current_server_state().ready_port() else {
            return;
        };
        let current = read_factories_paused(port)
            .unwrap_or_else(|_| desktop.factories_paused.load(Ordering::SeqCst));
        match set_factories_paused(port, !current) {
            Ok(updated) => {
                desktop.set_factories_paused_ui(updated);
                eprintln!("[honey-potter-desktop] pause_all={updated}");
            }
            Err(err) => {
                eprintln!("[honey-potter-desktop] failed to toggle pause all: {err}");
                desktop.set_factories_paused_ui(current);
            }
        }
    });
}

pub fn run() {
    let port = resolve_port(resolve_repo_root().as_deref());

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(DesktopState::new(port))
        .invoke_handler(tauri::generate_handler![
            desktop_server_state,
            desktop_retry_server,
            desktop_set_badge_count,
            desktop_notify,
            desktop_set_factories_paused,
        ])
        .setup(move |app| {
            let open_item =
                MenuItemBuilder::with_id(MENU_OPEN_ID, "Open Honey Potter").build(app)?;
            let pause_item =
                CheckMenuItem::with_id(app, MENU_PAUSE_ALL_ID, "Pause all factories", true, false, None::<&str>)?;
            let quit_item = MenuItemBuilder::with_id(MENU_QUIT_ID, "Quit").build(app)?;

            if let Ok(mut guard) = app.state::<DesktopState>().pause_item.lock() {
                *guard = Some(pause_item.clone());
            }

            let tray_menu = MenuBuilder::new(app)
                .item(&open_item)
                .item(&pause_item)
                .separator()
                .item(&quit_item)
                .build()?;

            let tray_icon = Image::from_bytes(include_bytes!("../icons/tray-template@2x.png"))?;
            TrayIconBuilder::with_id(TRAY_ID)
                .icon_templated(tray_icon)
                .tooltip("Honey Potter")
                .menu(&tray_menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app_handle, event| match event.id().as_ref() {
                    MENU_OPEN_ID => show_main_window(app_handle),
                    MENU_PAUSE_ALL_ID => toggle_pause_all(app_handle.clone()),
                    MENU_QUIT_ID => {
                        app_handle.state::<DesktopState>().stop_managed_server();
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            let notify_handle = app.handle().clone();
            let _ = app.notification().on_action(move |performed| {
                let route = performed
                    .notification()
                    .and_then(|n| {
                        notify_handle
                            .state::<DesktopState>()
                            .notification_routes
                            .lock()
                            .ok()
                            .and_then(|routes| routes.get(&n.id()).cloned())
                    })
                    .unwrap_or_else(|| "/inbox".to_string());
                show_main_window(&notify_handle);
                let _ = notify_handle.emit("desktop:navigate", route);
            });

            launch_server_async(app.handle().clone(), port);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Honey Potter desktop app");

    app.run(|app_handle, event| match event {
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            show_main_window(app_handle);
        }
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            app_handle.state::<DesktopState>().stop_managed_server();
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::sanitize_route;

    #[test]
    fn sanitize_route_allows_local_paths_only() {
        assert_eq!(sanitize_route("/runs/abc"), "/runs/abc");
        assert_eq!(sanitize_route("/chat/123"), "/chat/123");
        assert_eq!(sanitize_route("https://example.com"), "/inbox");
        assert_eq!(sanitize_route("//evil.example"), "/inbox");
        assert_eq!(sanitize_route(""), "/inbox");
    }
}
