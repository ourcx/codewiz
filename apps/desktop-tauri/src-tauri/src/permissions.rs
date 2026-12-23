use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionState {
    Granted,
    Denied,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsPermissionStatus {
    pub screen_recording: PermissionState,
    pub accessibility: PermissionState,
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{OsPermissionStatus, PermissionState};
    use std::process::Command;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> u8;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }

    pub fn check_permissions() -> OsPermissionStatus {
        // SAFETY: Both CoreGraphics and ApplicationServices functions are thread-safe read-only
        // permission preflight checks with no pointer arguments.
        let screen_ok = unsafe { CGPreflightScreenCaptureAccess() != 0 };
        let ax_ok = unsafe { AXIsProcessTrusted() != 0 };

        OsPermissionStatus {
            screen_recording: if screen_ok {
                PermissionState::Granted
            } else {
                PermissionState::Denied
            },
            accessibility: if ax_ok {
                PermissionState::Granted
            } else {
                PermissionState::Denied
            },
        }
    }

    pub fn open_permission_pane(permission: &str) -> Result<(), String> {
        let target_url = match permission.trim().to_ascii_lowercase().as_str() {
            "screen-recording" | "screen_recording" | "screenrecording" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            }
            "accessibility" | "ax" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
            other => {
                return Err(format!("不支持的权限设置面板: {other}"));
            }
        };

        let status = Command::new("/usr/bin/open")
            .arg(target_url)
            .status()
            .map_err(|err| format!("调用 macOS 系统设置失败: {err}"))?;

        if status.success() {
            Ok(())
        } else {
            Err(format!("打开系统设置面板失败（exit={status}）"))
        }
    }
}

#[cfg(target_os = "macos")]
pub fn check_permissions() -> OsPermissionStatus {
    macos::check_permissions()
}

#[cfg(target_os = "macos")]
pub fn open_permission_pane(permission: &str) -> Result<(), String> {
    macos::open_permission_pane(permission)
}

#[cfg(not(target_os = "macos"))]
pub fn check_permissions() -> OsPermissionStatus {
    OsPermissionStatus {
        screen_recording: PermissionState::Unknown,
        accessibility: PermissionState::Unknown,
    }
}

#[cfg(not(target_os = "macos"))]
pub fn open_permission_pane(_permission: &str) -> Result<(), String> {
    Ok(())
}
