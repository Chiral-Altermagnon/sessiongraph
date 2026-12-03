use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;

static RUNNING: AtomicBool = AtomicBool::new(false);

#[derive(Clone)]
pub struct Request {
    pub install: bool,
    receipt: PathBuf,
    expected_version: Option<String>,
}

pub fn request(args: &[String]) -> Option<Request> {
    if args.len() != 3 || !matches!(args[1].as_str(), "--cli-update" | "--cli-install") {
        return None;
    }
    let receipt = PathBuf::from(&args[2]);
    receipt.is_absolute().then_some(Request {
        install: args[1] == "--cli-install",
        receipt,
        expected_version: None,
    })
}

fn report(path: &Path, value: serde_json::Value) -> Result<(), String> {
    let temporary = path.with_extension("tmp");
    std::fs::write(&temporary, value.to_string()).map_err(|error| error.to_string())?;
    std::fs::rename(temporary, path).map_err(|error| error.to_string())
}

// Windows installers restart with the original host arguments. When a running GUI
// receives a CLI request, those arguments do not contain the receipt. Persist the
// handoff separately so both direct and forwarded requests finish in the new host.
#[cfg(any(windows, test))]
fn resume_pending(path: &Path) -> Option<Request> {
    let bytes = std::fs::read(path).ok()?;
    let _ = std::fs::remove_file(path);
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let receipt = PathBuf::from(value["receipt"].as_str()?);
    if !receipt.is_absolute() || !receipt.parent().is_some_and(Path::is_dir) {
        return None;
    }
    Some(Request { install: true, receipt, expected_version: Some(value["version"].as_str()?.into()) })
}

#[cfg(windows)]
pub fn resume(app: &tauri::AppHandle) -> Option<Request> {
    resume_pending(&app.path().app_local_data_dir().ok()?.join("cli-update.json"))
}

fn verify_version(expected: Option<&str>, installed: &str) -> Result<(), String> {
    if expected.is_some_and(|version| version != installed) {
        Err("The desktop installer did not finish updating SessionGraph.".into())
    } else { Ok(()) }
}

fn executable() -> Result<PathBuf, String> {
    std::env::var_os("APPIMAGE").map(PathBuf::from)
        .map(Ok).unwrap_or_else(std::env::current_exe).map_err(|error| error.to_string())
}

fn command(path: &Path) -> Command {
    let mut command = Command::new(path);
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

fn refresh_cli(app: &tauri::AppHandle, receipt: &Path) -> Result<(), String> {
    let resource = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources")
    } else { app.path().resource_dir().map_err(|error| error.to_string())?.join("resources") };
    let node = resource.join(if cfg!(windows) { "node.exe" } else { "node" });
    let status = command(&node).arg(resource.join("install-cli.mjs")).arg(executable()?)
        .status().map_err(|error| error.to_string())?;
    if !status.success() {
        return Err("The app was updated, but CLI setup failed. Reopen SessionGraph to retry CLI setup.".into());
    }
    let metadata: serde_json::Value = serde_json::from_slice(
        &std::fs::read(resource.join("cli-package.json")).map_err(|error| error.to_string())?
    ).map_err(|error| error.to_string())?;
    let version = app.package_info().version.to_string();
    if metadata["version"].as_str() != Some(version.as_str()) {
        return Err("The bundled CLI version does not match the installed app.".into());
    }
    report(receipt, serde_json::json!({ "state": "ready", "version": version }))
}

async fn update(app: &tauri::AppHandle, receipt: &Path, shutdown: &mut bool) -> Result<(), String> {
    report(receipt, serde_json::json!({ "state": "checking" }))?;
    let executable = executable()?;
    let updater = app.updater_builder()
        .timeout(Duration::from_secs(15))
        .build().map_err(|error| error.to_string())?;
    let Some(mut update) = updater.check().await.map_err(|error| error.to_string())? else {
        return refresh_cli(app, receipt);
    };
    update.timeout = Some(Duration::from_secs(10 * 60));
    report(receipt, serde_json::json!({ "state": "downloading", "version": update.version }))?;
    // The official updater verifies the version-bound signature before installation.
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|error| error.to_string())?;
    report(receipt, serde_json::json!({ "state": "installing", "version": update.version }))?;
    #[cfg(windows)]
    let pending = {
        let directory = app.path().app_local_data_dir().map_err(|error| error.to_string())?;
        std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
        let path = directory.join("cli-update.json");
        report(&path, serde_json::json!({ "receipt": receipt, "version": update.version }))?;
        path
    };
    *shutdown = true;
    // Windows invokes the updater's cleanup hook before launching its installer.
    #[cfg(not(windows))]
    app.cleanup_before_exit();
    if let Err(error) = update.install(bytes) {
        #[cfg(windows)]
        let _ = std::fs::remove_file(pending);
        return Err(error.to_string());
    }
    // Windows exits inside install; the new host picks up the saved handoff.
    // AppImages must launch the replaced image to obtain the new mounted resources.
    let mut installer = command(&executable);
    #[cfg(target_os = "linux")]
    installer.env("APPIMAGE_EXTRACT_AND_RUN", "1");
    let status = installer.arg("--cli-install").arg(receipt)
        .status().map_err(|error| error.to_string())?;
    if !status.success() {
        return Err("The app was updated, but CLI setup failed. Reopen SessionGraph to retry CLI setup.".into());
    }
    let result: serde_json::Value = serde_json::from_slice(
        &std::fs::read(receipt).map_err(|error| error.to_string())?
    ).map_err(|error| error.to_string())?;
    if result["state"] != "ready" || result["version"].as_str() != Some(update.version.as_str()) {
        return Err("Could not verify the installed CLI version.".into());
    }
    Ok(())
}

pub fn start(app: tauri::AppHandle, request: Request, exit_when_done: bool) {
    if RUNNING.swap(true, Ordering::SeqCst) {
        let _ = report(&request.receipt, serde_json::json!({ "state": "error", "error": "A desktop update is already running." }));
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut shutdown = false;
        let result = if request.install {
            verify_version(request.expected_version.as_deref(), &app.package_info().version.to_string())
                .and_then(|_| refresh_cli(&app, &request.receipt))
        } else { update(&app, &request.receipt, &mut shutdown).await };
        let code = if let Err(error) = result {
            let _ = report(&request.receipt, serde_json::json!({ "state": "error", "error": error }));
            1
        } else { 0 };
        RUNNING.store(false, Ordering::SeqCst);
        if exit_when_done || shutdown { app.exit(code); }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cli_modes_require_an_explicit_absolute_receipt() {
        let path = std::env::temp_dir().join("sessiongraph-update-result.json");
        for mode in ["--cli-update", "--cli-install"] {
            let parsed = request(&["SessionGraph".into(), mode.into(), path.to_string_lossy().into_owned()]).unwrap();
            assert_eq!(parsed.install, mode == "--cli-install");
        }
        assert!(request(&["SessionGraph".into()]).is_none());
        assert!(request(&["SessionGraph".into(), "--cli-update".into(), "relative.json".into()]).is_none());
        assert!(request(&["SessionGraph".into(), "--other".into(), path.to_string_lossy().into_owned()]).is_none());
    }

    #[test]
    fn installer_handoff_requires_the_requested_version_and_replaces_receipts() {
        let directory = std::env::temp_dir().join(format!("sessiongraph-handoff-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let receipt = directory.join("result.json");
        let pending = directory.join("pending.json");
        report(&receipt, serde_json::json!({ "state": "installing" })).unwrap();
        report(&pending, serde_json::json!({ "receipt": receipt, "version": "1.2.3" })).unwrap();
        let request = resume_pending(&pending).unwrap();
        assert!(request.install);
        assert_eq!(request.receipt, receipt);
        assert!(verify_version(request.expected_version.as_deref(), "1.2.3").is_ok());
        assert!(verify_version(request.expected_version.as_deref(), "1.2.2").is_err());
        assert!(!pending.exists());
        report(&receipt, serde_json::json!({ "state": "ready", "version": "1.2.3" })).unwrap();
        let result: serde_json::Value = serde_json::from_slice(&std::fs::read(&receipt).unwrap()).unwrap();
        assert_eq!(result["state"], "ready");
        std::fs::write(&pending, b"invalid").unwrap();
        assert!(resume_pending(&pending).is_none());
        assert!(!pending.exists());
        std::fs::remove_dir_all(directory).unwrap();
    }
}
