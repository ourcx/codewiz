use crate::daemon::{DaemonInfo, DaemonManager};
use crate::permissions::{self, OsPermissionStatus};
use crate::shortcuts::{self, EmergencyStopResponse};
use crate::tray;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use tauri::{AppHandle, State};

#[tauri::command]
pub fn get_daemon_info(daemon: State<'_, Arc<DaemonManager>>) -> DaemonInfo {
    daemon.info()
}

#[tauri::command]
pub async fn restart_daemon(
    daemon: State<'_, Arc<DaemonManager>>,
) -> Result<DaemonInfo, String> {
    let manager = Arc::clone(daemon.inner());
    tauri::async_runtime::spawn_blocking(move || manager.restart())
        .await
        .map_err(|err| format!("重启 Daemon 任务异常: {err}"))?
}

#[tauri::command]
pub fn check_permissions() -> OsPermissionStatus {
    permissions::check_permissions()
}

/// Alias matching `@codewiz/ui` `TauriBridge.invokeHost({ type: 'check-os-permissions' })`.
#[tauri::command]
pub fn check_os_permissions() -> OsPermissionStatus {
    permissions::check_permissions()
}

#[tauri::command]
pub fn open_permission_pane(permission: String) -> Result<(), String> {
    permissions::open_permission_pane(&permission)
}

/// Alias matching `@codewiz/ui` `TauriBridge.invokeHost({ type: 'open-permission-settings' })`.
#[tauri::command]
pub fn open_permission_settings(permission: String) -> Result<(), String> {
    permissions::open_permission_pane(&permission)
}

#[tauri::command]
pub async fn trigger_emergency_stop(app: AppHandle) -> EmergencyStopResponse {
    tauri::async_runtime::spawn_blocking(move || {
        shortcuts::trigger_emergency_stop_for_app(&app, "ipc-command")
    })
    .await
    .unwrap_or_else(|err| EmergencyStopResponse {
        ok: false,
        status_code: None,
        message: format!("急停任务执行失败: {err}"),
    })
}

/// Alias matching `@codewiz/ui` `TauriBridge.dispatch({ type: 'skydive/emergency-stop' })`.
#[tauri::command]
pub async fn skydive_emergency_stop(app: AppHandle) -> EmergencyStopResponse {
    trigger_emergency_stop(app).await
}

#[tauri::command]
pub fn set_tray_badge(app: AppHandle, count: u32, attention: Option<bool>) -> Result<(), String> {
    tray::set_tray_badge(&app, count, attention.unwrap_or(false))
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("仅允许打开 http:// 或 https:// 外部链接".to_string());
    }

    #[cfg(target_os = "macos")]
    let status = Command::new("/usr/bin/open").arg(trimmed).status();

    #[cfg(target_os = "linux")]
    let status = Command::new("xdg-open").arg(trimmed).status();

    #[cfg(target_os = "windows")]
    let status = Command::new("cmd")
        .args(["/C", "start", "", trimmed])
        .status();

    match status {
        Ok(exit) if exit.success() => Ok(()),
        Ok(exit) => Err(format!("打开外部链接失败（exit={exit}）")),
        Err(err) => Err(format!("调用系统浏览器失败: {err}")),
    }
}

#[tauri::command]
pub async fn pick_workspace_dir(default_path: Option<String>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || pick_workspace_dir_blocking(default_path))
        .await
        .map_err(|err| format!("目录选择任务异常: {err}"))?
}

#[tauri::command]
pub async fn pick_files(
    default_path: Option<String>,
    multiple: Option<bool>,
) -> Result<Option<Vec<String>>, String> {
    let allow_multiple = multiple.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || pick_files_blocking(default_path, allow_multiple))
        .await
        .map_err(|err| format!("文件选择任务异常: {err}"))?
}

fn normalize_existing_path(default_path: Option<String>) -> Option<String> {
    let raw = default_path?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if Path::new(trimmed).exists() {
        Some(trimmed.to_string())
    } else {
        None
    }
}

#[cfg(any(target_os = "macos", test))]
fn is_macos_user_cancel(stderr: &str) -> bool {
    stderr.contains("-128") || stderr.contains("User canceled")
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn parse_file_picker_json(stdout: &str) -> Result<Option<Vec<String>>, String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let paths: Vec<String> = serde_json::from_str(trimmed)
        .map_err(|err| format!("解析文件选择结果失败: {err}"))?;
    let filtered: Vec<String> = paths
        .into_iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect();
    if filtered.is_empty() {
        Ok(None)
    } else {
        Ok(Some(filtered))
    }
}

#[cfg(target_os = "macos")]
fn pick_workspace_dir_blocking(default_path: Option<String>) -> Result<Option<String>, String> {
    const SCRIPT: &str = r#"
function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const opts = { withPrompt: "选择工作区目录" };
  if (argv.length > 0 && argv[0]) {
    opts.defaultLocation = Path(argv[0]);
  }
  try {
    const folder = app.chooseFolder(opts);
    return folder.toString();
  } catch (e) {
    if (e && (e.errorNumber === -128 || String(e).indexOf("-128") !== -1)) {
      return "";
    }
    throw e;
  }
}
"#;
    let mut cmd = Command::new("/usr/bin/osascript");
    cmd.args(["-l", "JavaScript", "-e", SCRIPT, "--"]);
    if let Some(existing) = normalize_existing_path(default_path) {
        cmd.arg(existing);
    }
    let output = cmd
        .output()
        .map_err(|err| format!("调用 macOS 目录选择器失败: {err}"))?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        if is_macos_user_cancel(&stderr) {
            return Ok(None);
        }
        return Err(format!("目录选择器执行失败: {}", stderr.trim()));
    }
    let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if selected.is_empty() {
        Ok(None)
    } else {
        Ok(Some(selected))
    }
}

#[cfg(target_os = "macos")]
fn pick_files_blocking(
    default_path: Option<String>,
    allow_multiple: bool,
) -> Result<Option<Vec<String>>, String> {
    const SCRIPT: &str = r#"
function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const allowMultiple = argv[0] === "true";
  const opts = { withPrompt: "选择文件", multipleSelectionsAllowed: allowMultiple };
  if (argv.length > 1 && argv[1]) {
    opts.defaultLocation = Path(argv[1]);
  }
  try {
    const selected = app.chooseFile(opts);
    const list = Array.isArray(selected) ? selected : [selected];
    return JSON.stringify(list.map(function (item) { return item.toString(); }));
  } catch (e) {
    if (e && (e.errorNumber === -128 || String(e).indexOf("-128") !== -1)) {
      return "";
    }
    throw e;
  }
}
"#;
    let mut cmd = Command::new("/usr/bin/osascript");
    cmd.args([
        "-l",
        "JavaScript",
        "-e",
        SCRIPT,
        "--",
        if allow_multiple { "true" } else { "false" },
    ]);
    if let Some(existing) = normalize_existing_path(default_path) {
        cmd.arg(existing);
    }
    let output = cmd
        .output()
        .map_err(|err| format!("调用 macOS 文件选择器失败: {err}"))?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        if is_macos_user_cancel(&stderr) {
            return Ok(None);
        }
        return Err(format!("文件选择器执行失败: {}", stderr.trim()));
    }
    parse_file_picker_json(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(target_os = "linux")]
fn pick_workspace_dir_blocking(default_path: Option<String>) -> Result<Option<String>, String> {
    let mut cmd = Command::new("zenity");
    cmd.args(["--file-selection", "--directory", "--title=选择工作区目录"]);
    if let Some(existing) = normalize_existing_path(default_path) {
        cmd.arg(format!("--filename={existing}/"));
    }
    let output = cmd
        .output()
        .map_err(|err| format!("调用系统目录选择器失败（需要 zenity）: {err}"))?;
    if output.status.code() == Some(1) {
        return Ok(None);
    }
    if !output.status.success() {
        return Err(format!(
            "目录选择器执行失败: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if selected.is_empty() {
        Ok(None)
    } else {
        Ok(Some(selected))
    }
}

#[cfg(target_os = "linux")]
fn pick_files_blocking(
    default_path: Option<String>,
    allow_multiple: bool,
) -> Result<Option<Vec<String>>, String> {
    let mut cmd = Command::new("zenity");
    cmd.args(["--file-selection", "--title=选择文件"]);
    if allow_multiple {
        cmd.args(["--multiple", "--separator=\n"]);
    }
    if let Some(existing) = normalize_existing_path(default_path) {
        cmd.arg(format!("--filename={existing}"));
    }
    let output = cmd
        .output()
        .map_err(|err| format!("调用系统文件选择器失败（需要 zenity）: {err}"))?;
    if output.status.code() == Some(1) {
        return Ok(None);
    }
    if !output.status.success() {
        return Err(format!(
            "文件选择器执行失败: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let files: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();
    if files.is_empty() {
        Ok(None)
    } else {
        Ok(Some(files))
    }
}

#[cfg(target_os = "windows")]
fn pick_workspace_dir_blocking(default_path: Option<String>) -> Result<Option<String>, String> {
    const SCRIPT: &str = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
if ($env:CODEWIZ_PICKER_DEFAULT_PATH) { $dlg.SelectedPath = $env:CODEWIZ_PICKER_DEFAULT_PATH }
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }
"#;
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-STA", "-Command", SCRIPT]);
    if let Some(existing) = normalize_existing_path(default_path) {
        cmd.env("CODEWIZ_PICKER_DEFAULT_PATH", existing);
    }
    let output = cmd
        .output()
        .map_err(|err| format!("调用 Windows 目录选择器失败: {err}"))?;
    if !output.status.success() {
        return Err(format!(
            "目录选择器执行失败: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if selected.is_empty() {
        Ok(None)
    } else {
        Ok(Some(selected))
    }
}

#[cfg(target_os = "windows")]
fn pick_files_blocking(
    default_path: Option<String>,
    allow_multiple: bool,
) -> Result<Option<Vec<String>>, String> {
    const SCRIPT: &str = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Multiselect = ($env:CODEWIZ_PICKER_MULTIPLE -eq "true")
if ($env:CODEWIZ_PICKER_DEFAULT_PATH) { $dlg.InitialDirectory = $env:CODEWIZ_PICKER_DEFAULT_PATH }
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  ConvertTo-Json -InputObject @($dlg.FileNames) -Compress
}
"#;
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-STA", "-Command", SCRIPT]);
    cmd.env(
        "CODEWIZ_PICKER_MULTIPLE",
        if allow_multiple { "true" } else { "false" },
    );
    if let Some(existing) = normalize_existing_path(default_path) {
        cmd.env("CODEWIZ_PICKER_DEFAULT_PATH", existing);
    }
    let output = cmd
        .output()
        .map_err(|err| format!("调用 Windows 文件选择器失败: {err}"))?;
    if !output.status.success() {
        return Err(format!(
            "文件选择器执行失败: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    parse_file_picker_json(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_file_picker_json_and_handles_cancel() {
        assert_eq!(parse_file_picker_json("").expect("empty"), None);
        assert_eq!(parse_file_picker_json("   \n").expect("whitespace"), None);
        assert_eq!(parse_file_picker_json("[]").expect("empty array"), None);
        assert_eq!(
            parse_file_picker_json(r#"["/tmp/a b.ts","/tmp/中文.md"]"#).expect("files"),
            Some(vec!["/tmp/a b.ts".to_string(), "/tmp/中文.md".to_string()])
        );
    }

    #[test]
    fn detects_macos_cancel_and_filters_missing_default_path() {
        assert!(is_macos_user_cancel("execution error: User canceled. (-128)"));
        assert!(!is_macos_user_cancel("permission denied"));
        assert_eq!(
            normalize_existing_path(Some("/nonexistent/codewiz-path-xyz".to_string())),
            None
        );
        assert!(normalize_existing_path(Some(env!("CARGO_MANIFEST_DIR").to_string())).is_some());
    }
}
