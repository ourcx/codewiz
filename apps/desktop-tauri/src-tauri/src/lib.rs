pub mod commands;
pub mod daemon;
pub mod permissions;
pub mod shortcuts;
pub mod tray;

use crate::daemon::DaemonManager;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use tauri::{Manager, RunEvent, WindowEvent};

pub struct AppExitState {
    pub allow_exit: AtomicBool,
}

impl Default for AppExitState {
    fn default() -> Self {
        Self {
            allow_exit: AtomicBool::new(false),
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let daemon = Arc::new(DaemonManager::new(None));
    let daemon_for_setup = Arc::clone(&daemon);

    let app = tauri::Builder::default()
        .manage(daemon)
        .manage(AppExitState::default())
        .setup(move |app| {
            tray::setup_tray(app)?;

            // Start the local Node.js Daemon off the UI thread so the desktop window renders immediately.
            let daemon_bg = Arc::clone(&daemon_for_setup);
            thread::Builder::new()
                .name("codewiz-daemon-boot".to_string())
                .spawn(move || {
                    if let Err(err) = daemon_bg.start() {
                        eprintln!("[codewiz-desktop] daemon initial start notice: {err}");
                    }
                    daemon_bg.start_watchdog();
                })
                .ok();

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let exit_state = window.app_handle().state::<AppExitState>();
                    if !exit_state.allow_exit.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_daemon_info,
            commands::restart_daemon,
            commands::check_permissions,
            commands::check_os_permissions,
            commands::open_permission_pane,
            commands::open_permission_settings,
            commands::trigger_emergency_stop,
            commands::skydive_emergency_stop,
            commands::set_tray_badge,
            commands::open_external_url,
            commands::pick_workspace_dir,
            commands::pick_files,
        ])
        .build(tauri::generate_context!())
        .expect("error while building CodeWiz Tauri application");

    app.run(|app_handle, event| match event {
        RunEvent::Exit => {
            let daemon = app_handle.state::<Arc<DaemonManager>>();
            daemon.shutdown();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            tray::show_main_window(app_handle);
        }
        _ => {}
    });
}
