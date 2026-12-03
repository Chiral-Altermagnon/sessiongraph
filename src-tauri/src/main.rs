#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{io::{BufRead, BufReader}, process::{Child, Command, Stdio}, sync::Mutex, time::Duration};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
mod cli_update;

struct Backend(Mutex<Child>);
impl tauri::Resource for Backend {}
impl Drop for Backend { fn drop(&mut self) { if let Ok(child) = self.0.get_mut() { let _ = child.kill(); let _ = child.wait(); } } }

fn main() {
    let cli = cli_update::request(&std::env::args().collect::<Vec<_>>());
    let mut builder = tauri::Builder::default();
    // The updated binary refreshes its CLI while the updater process exits.
    if !cli.as_ref().is_some_and(|request| request.install) {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if let Some(request) = cli_update::request(&args) {
                cli_update::start(app.clone(), request, false);
                return;
            }
            if let Some(window) = app.get_webview_window("main") { let _ = window.show(); let _ = window.set_focus(); }
        }));
    }
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            #[cfg(windows)]
            if let Some(request) = cli_update::resume(app.handle()) {
                cli_update::start(app.handle().clone(), request, true);
                return Ok(());
            }
            if let Some(request) = cli.clone() {
                cli_update::start(app.handle().clone(), request, true);
                return Ok(());
            }
            let resource = if cfg!(debug_assertions) {
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources")
            } else { app.path().resource_dir()?.join("resources") };
            let node = resource.join(if cfg!(windows) { "node.exe" } else { "node" });
            let mut command = Command::new(&node);
            command.arg(resource.join("server.mjs")).arg("--assets").arg(resource.join("web"))
                .arg("--parent-pid").arg(std::process::id().to_string()).arg("--desktop")
                .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::inherit());
            #[cfg(windows)] {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x08000000);
            }
            let mut child = command.spawn()?;
            let stdout = child.stdout.take().ok_or("Backend did not provide stdout")?;
            let (sender, receiver) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut line = String::new();
                let result = BufReader::new(stdout).read_line(&mut line).map(|_| line);
                let _ = sender.send(result);
            });
            let line = match receiver.recv_timeout(Duration::from_secs(30)) {
                Ok(Ok(line)) => line,
                _ => { let _ = child.kill(); return Err("SessionGraph local backend could not start".into()); }
            };
            let ready: serde_json::Value = serde_json::from_str(&line)?;
            let url: tauri::Url = ready["url"].as_str().ok_or("Missing backend URL")?.parse()?;
            if url.host_str() != Some("127.0.0.1") { let _ = child.kill(); return Err("Invalid local backend URL".into()); }
            let origin = url.origin();
            // Resources are dropped by cleanup_before_exit, including Windows updater exits
            // and direct restarts that can bypass RunEvent::Exit. Release the bundled Node first.
            app.resources_table().add(Backend(Mutex::new(child)));
            app.add_capability(tauri::ipc::CapabilityBuilder::new("desktop-updates")
                .window("main").local(false).remote(format!("{}/*", origin.ascii_serialization()))
                .permission("updater:allow-check").permission("updater:allow-download")
                .permission("updater:allow-install").permission("core:resources:allow-close")
                .permission("process:allow-restart")
                // The opener's injected _blank click handler uses IPC, not on_navigation.
                // Allow web links only; do not grant file/path or custom-protocol access.
                .permission_scoped("opener:allow-open-url", vec![
                    serde_json::json!({ "url": "https://*" }),
                    serde_json::json!({ "url": "http://*" }),
                ], vec![])
                .permission("dialog:allow-save").permission("dialog:allow-open").permission("fs:allow-write-file"))?;
            let handle = app.handle().clone();
            let external = app.handle().clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .background_color(tauri::window::Color(8, 14, 19, 255)).theme(Some(tauri::Theme::Dark));
            #[cfg(target_os = "macos")]
            let window = window.title_bar_style(tauri::TitleBarStyle::Transparent);
            window
                .title("SessionGraph — Explore & visualize all your LLM sessions").inner_size(1440.0, 960.0).min_inner_size(380.0, 600.0)
                .on_new_window(move |url, _| {
                    if ["http", "https"].contains(&url.scheme()) { let _ = external.opener().open_url(url.as_str(), None::<&str>); }
                    tauri::webview::NewWindowResponse::Deny
                })
                .on_navigation(move |url| {
                    if url.origin() == origin { return true; }
                    if ["http", "https"].contains(&url.scheme()) { let _ = handle.opener().open_url(url.as_str(), None::<&str>); }
                    false
                }).build()?;
            // Release installs expose the bundled CLI without requiring a system Node.
            // Keep setup separate from the backend so failures do not block the app.
            #[cfg(not(debug_assertions))]
            {
                let executable = std::env::var_os("APPIMAGE").map(std::path::PathBuf::from)
                    .or_else(|| std::env::current_exe().ok());
                if let Some(executable) = executable {
                    let mut installer = Command::new(&node);
                    installer.arg(resource.join("install-cli.mjs")).arg(executable)
                        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit());
                    #[cfg(windows)] {
                        use std::os::windows::process::CommandExt;
                        installer.creation_flags(0x08000000);
                    }
                    match installer.spawn() {
                        Ok(mut child) => { std::thread::spawn(move || {
                            if let Err(error) = child.wait() { eprintln!("SessionGraph CLI setup failed: {error}"); }
                        }); },
                        Err(error) => eprintln!("SessionGraph CLI setup failed: {error}"),
                    }
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Could not build SessionGraph")
        .run(|_, _| {});
}
