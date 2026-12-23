use crate::daemon::DaemonManager;
use crate::shortcuts;
use crate::AppExitState;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Manager};

pub const TRAY_ID: &str = "codewiz-main-tray";

pub fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let is_visible = window.is_visible().unwrap_or(false);
        if is_visible {
            let _ = window.hide();
        } else {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let toggle_item = MenuItem::with_id(
        app,
        "toggle_window",
        "显示 / 隐藏 CodeWiz",
        true,
        None::<&str>,
    )?;
    let stop_item = MenuItem::with_id(
        app,
        "emergency_stop",
        "紧急停止 Skydive",
        true,
        None::<&str>,
    )?;
    let restart_item = MenuItem::with_id(
        app,
        "restart_daemon",
        "重启本地 Daemon",
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 CodeWiz", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &toggle_item,
            &stop_item,
            &restart_item,
            &separator,
            &quit_item,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("CodeWiz")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "toggle_window" => toggle_main_window(app),
            "emergency_stop" => {
                let handle = app.clone();
                thread::spawn(move || {
                    let _ = shortcuts::trigger_emergency_stop_for_app(&handle, "tray");
                });
            }
            "restart_daemon" => {
                let daemon = Arc::clone(app.state::<Arc<DaemonManager>>().inner());
                thread::spawn(move || {
                    let _ = daemon.restart();
                });
            }
            "quit" => {
                let exit_state = app.state::<AppExitState>();
                exit_state.allow_exit.store(true, Ordering::SeqCst);
                let daemon = app.state::<Arc<DaemonManager>>();
                daemon.shutdown();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _tray = builder.build(app)?;
    Ok(())
}

pub fn set_tray_badge(app: &AppHandle, count: u32, attention: bool) -> Result<(), String> {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return Ok(());
    };

    let tooltip = if count > 0 {
        format!("CodeWiz ({count} 条待处理)")
    } else {
        "CodeWiz".to_string()
    };
    tray.set_tooltip(Some(&tooltip))
        .map_err(|err| format!("更新托盘提示失败: {err}"))?;

    #[cfg(target_os = "macos")]
    {
        let title = if count > 0 {
            if attention {
                format!(" !{count}")
            } else {
                format!(" {count}")
            }
        } else {
            String::new()
        };
        let _ = tray.set_title(Some(&title));
    }

    #[cfg(not(target_os = "macos"))]
    let _ = attention;

    Ok(())
}
