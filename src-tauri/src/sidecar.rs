//! Managed Python sidecar lifecycle, non-blocking startup, and diagnostics.
//!
//! Packaged builds spawn `backend\backend.exe` on an ephemeral loopback port
//! negotiated over stdout (`TAFSEER_SIDECAR_READY:port=XXXXX`). Cold starts on
//! unsigned Windows builds can take longer while Windows Defender scans the
//! extracted binaries, so startup runs asynchronously without blocking window
//! creation, uses a generous handshake budget, never silently redirects a
//! starting or failed sidecar to port 8008, and supports explicit recovery via
//! `restart_sidecar`.

use std::collections::VecDeque;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{Emitter, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

use crate::job_object::SidecarJobObject;

/// Port used only when the bundled sidecar folder is not staged (for example a
/// dev run against a manually started `python backend/main.py` on 8008).
pub(crate) const FALLBACK_SIDECAR_PORT: u16 = 8008;

/// How long the shell waits for the sidecar's stdout handshake.
///
/// Startup is non-blocking (the splash and window open immediately), so a
/// generous 120s budget lets slow cold starts / Windows Defender scans finish
/// without stranding the user, while warm starts still complete in seconds.
pub(crate) const SIDECAR_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(120);

/// Event emitted whenever the shell's sidecar lifecycle snapshot changes.
pub(crate) const SIDECAR_STATUS_EVENT: &str = "sidecar://status";

const SIDECAR_RESOURCE_DIR: &str = "backend";

#[cfg(windows)]
const SIDECAR_EXE: &str = "backend.exe";
#[cfg(not(windows))]
const SIDECAR_EXE: &str = "backend";

const OUTPUT_RING_MAX_LINES: usize = 24;
const OUTPUT_LINE_MAX_CHARS: usize = 300;
const SHELL_LOG_MAX_BYTES: u64 = 1024 * 1024;

/// Writable, user-scoped directories handed to `backend.exe` through the
/// environment. Keeping them under `%LOCALAPPDATA%` means imported fonts,
/// logs and job files survive reinstalls and are writable in packaged builds.
pub(crate) struct SidecarPaths {
    pub(crate) fonts_dir: PathBuf,
    pub(crate) work_dir: PathBuf,
    pub(crate) log_dir: PathBuf,
}

pub(crate) fn sidecar_paths(app: &tauri::AppHandle) -> SidecarPaths {
    let root = crate::local_app_data_dir(app).join("Tafseer Clipper");
    SidecarPaths {
        fonts_dir: root.join("fonts"),
        work_dir: root.join("work"),
        log_dir: root.join("logs"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SidecarPhase {
    Starting,
    Ready,
    Missing,
    SpawnError,
    Exited,
    Timeout,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarSnapshot {
    pub(crate) phase: SidecarPhase,
    pub(crate) url: Option<String>,
    pub(crate) port: Option<u16>,
    pub(crate) token: Option<String>,
    pub(crate) generation: u64,
    pub(crate) executable: Option<String>,
    pub(crate) executable_exists: bool,
    pub(crate) startup_ms: Option<u64>,
    pub(crate) exit_code: Option<i32>,
    pub(crate) error: Option<String>,
    pub(crate) recent_output: Vec<String>,
    pub(crate) log_path: String,
    pub(crate) shell_log_path: String,
}

impl SidecarSnapshot {
    fn initial(log_path: &Path, shell_log_path: &Path) -> Self {
        Self {
            phase: SidecarPhase::Starting,
            url: None,
            port: None,
            token: None,
            generation: 0,
            executable: None,
            executable_exists: false,
            startup_ms: None,
            exit_code: None,
            error: None,
            recent_output: Vec::new(),
            log_path: log_path.to_string_lossy().into_owned(),
            shell_log_path: shell_log_path.to_string_lossy().into_owned(),
        }
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn fallback_random_bytes() -> [u8; 32] {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = Sha256::new();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
    let marker = 0u8;
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(counter.to_le_bytes());
    hasher.update((&marker as *const u8 as usize).to_le_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest[..32]);
    out
}

#[cfg(windows)]
pub(crate) fn generate_auth_token() -> String {
    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut core::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let mut buf = [0u8; 32];
    // SAFETY: `buf` is a valid mutable 32-byte allocation and `null_mut()` selects
    // the system preferred RNG when `BCRYPT_USE_SYSTEM_PREFERRED_RNG` is set.
    let status = unsafe {
        BCryptGenRandom(
            core::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        buf = fallback_random_bytes();
    }
    hex_encode(&buf)
}

#[cfg(not(windows))]
pub(crate) fn generate_auth_token() -> String {
    use std::io::Read;
    let mut buf = [0u8; 32];
    let ok = std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut buf))
        .is_ok();
    if !ok {
        buf = fallback_random_bytes();
    }
    hex_encode(&buf)
}

fn redact_token(text: &str, token: Option<&str>) -> String {
    match token {
        Some(secret) if !secret.is_empty() => text.replace(secret, "[REDACTED]"),
        _ => text.to_string(),
    }
}

/// Bounded ring buffer of startup output lines for support diagnostics.
#[derive(Debug, Default)]
pub(crate) struct OutputRing {
    lines: VecDeque<String>,
}

impl OutputRing {
    pub(crate) fn push_chunk(&mut self, text: &str) -> bool {
        let mut changed = false;
        for raw_line in text.lines() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() || trimmed.starts_with("TAFSEER_SIDECAR_READY:") {
                continue;
            }
            let truncated = truncate_chars(trimmed, OUTPUT_LINE_MAX_CHARS);
            if self.lines.len() >= OUTPUT_RING_MAX_LINES {
                self.lines.pop_front();
            }
            self.lines.push_back(truncated);
            changed = true;
        }
        changed
    }

    pub(crate) fn to_vec(&self) -> Vec<String> {
        self.lines.iter().cloned().collect()
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_none() {
        prefix
    } else if max_chars > 1 {
        let mut shortened: String = prefix.chars().take(max_chars - 1).collect();
        shortened.push('…');
        shortened
    } else {
        prefix
    }
}

/// Extract the ephemeral port announced on stdout (`TAFSEER_SIDECAR_READY:port=XXXXX`).
pub(crate) fn parse_ready_port(text: &str) -> Option<u16> {
    for raw_line in text.lines() {
        if let Some(rest) = raw_line
            .trim()
            .strip_prefix("TAFSEER_SIDECAR_READY:port=")
        {
            if let Ok(port) = rest.trim().parse::<u16>() {
                if port > 0 {
                    return Some(port);
                }
            }
        }
    }
    None
}

/// Build the webview initialization script for the current startup snapshot.
///
/// Only injects `__TAFSEER_SIDECAR_URL__` when a URL is actually known (either
/// the sidecar already bound its port or the dev fallback is active). When the
/// sidecar is still booting, marks `__TAFSEER_SIDECAR_PENDING__ = true` so the
/// renderer waits for `sidecar://status` instead of polling `:8008`.
pub(crate) fn initialization_script_for_snapshot(snapshot: &SidecarSnapshot) -> String {
    let mut script = if let Some(ref url) = snapshot.url {
        let json_url = serde_json::to_string(url)
            .unwrap_or_else(|_| format!("\"http://127.0.0.1:{FALLBACK_SIDECAR_PORT}\""));
        format!(
            "window.__TAFSEER_SIDECAR_URL__ = {json_url};\n\
             window.__TAFSEER_SIDECAR_PENDING__ = false;\n"
        )
    } else if snapshot.phase == SidecarPhase::Starting {
        "window.__TAFSEER_SIDECAR_PENDING__ = true;\n".to_string()
    } else {
        "window.__TAFSEER_SIDECAR_PENDING__ = false;\n".to_string()
    };
    if let Some(ref token) = snapshot.token {
        if let Ok(json_token) = serde_json::to_string(token) {
            script.push_str(&format!(
                "window.__TAFSEER_SIDECAR_TOKEN__ = {json_token};\n"
            ));
        }
    }
    script
}

/// Retry/Refresh must never tear down a sidecar that is still starting or healthy.
pub(crate) fn should_respawn_on_restart(phase: SidecarPhase) -> bool {
    !matches!(phase, SidecarPhase::Starting | SidecarPhase::Ready)
}

/// Append one timestamped line to `shell.log`, rotating over 1 MB. Best-effort.
pub(crate) fn append_shell_log(log_path: &Path, message: &str) {
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::metadata(log_path).is_ok_and(|meta| meta.len() >= SHELL_LOG_MAX_BYTES) {
        let backup = PathBuf::from(format!("{}.1", log_path.display()));
        let _ = std::fs::remove_file(&backup);
        let _ = std::fs::rename(log_path, &backup);
    }
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "[{timestamp}] {message}");
    }
}

fn resolved_sidecar_candidate(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|error| format!("Could not resolve the resource directory ({error})"))?;
    Ok(resource_dir.join(SIDECAR_RESOURCE_DIR).join(SIDECAR_EXE))
}

struct SidecarInner {
    child: Option<CommandChild>,
    job_object: Option<SidecarJobObject>,
    snapshot: SidecarSnapshot,
    stopping: bool,
}

/// Process-wide manager for the spawned Python sidecar.
pub(crate) struct SidecarManager {
    inner: Mutex<SidecarInner>,
    /// Serializes synchronous `start` / `restart_if_stopped` / `stop` calls
    /// without ever being acquired by the background stdout task or `snapshot()`.
    lifecycle: Mutex<()>,
}

impl SidecarManager {
    pub(crate) fn new(paths: &SidecarPaths) -> Self {
        let log_path = paths.log_dir.join("sidecar.log");
        let shell_log_path = paths.log_dir.join("shell.log");
        Self {
            inner: Mutex::new(SidecarInner {
                child: None,
                job_object: None,
                snapshot: SidecarSnapshot::initial(&log_path, &shell_log_path),
                stopping: false,
            }),
            lifecycle: Mutex::new(()),
        }
    }

    pub(crate) fn snapshot(&self) -> SidecarSnapshot {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot
            .clone()
    }

    /// Spawn `backend.exe` without blocking for the stdout handshake.
    pub(crate) fn start(&self, app: &tauri::AppHandle) -> SidecarSnapshot {
        let _guard = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.start_locked(app)
    }

    /// Respawn the sidecar only if it is no longer starting or running.
    pub(crate) fn restart_if_stopped(&self, app: &tauri::AppHandle) -> SidecarSnapshot {
        let _guard = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let current = self.snapshot();
        if !should_respawn_on_restart(current.phase) {
            return current;
        }
        self.start_locked(app)
    }

    /// Stop the active sidecar process tree cleanly (idempotent).
    pub(crate) fn stop(&self) {
        let _guard = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.stop_locked();
    }

    fn stop_locked(&self) {
        let (child, job_object, shell_log_path) = {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.stopping = true;
            let child = inner.child.take();
            let job_object = inner.job_object.take();
            let shell_log_path = PathBuf::from(&inner.snapshot.shell_log_path);
            (child, job_object, shell_log_path)
        };
        if let Some(child) = child {
            let pid = child.pid();
            match child.kill() {
                Ok(()) => {
                    let msg = format!("stopped {SIDECAR_EXE} (pid {pid})");
                    eprintln!("[tafseer] {msg}");
                    append_shell_log(&shell_log_path, &msg);
                }
                Err(error) => {
                    let msg = format!("failed to stop {SIDECAR_EXE} (pid {pid}): {error}");
                    eprintln!("[tafseer] {msg}");
                    append_shell_log(&shell_log_path, &msg);
                }
            }
        }
        // Dropping the Job Object handle closes the final reference and tears down
        // any lingering FFmpeg/worker child processes in the sidecar tree.
        drop(job_object);
    }

    fn start_locked(&self, app: &tauri::AppHandle) -> SidecarSnapshot {
        self.stop_locked();

        let paths = sidecar_paths(app);
        let _ = std::fs::create_dir_all(&paths.fonts_dir);
        let _ = std::fs::create_dir_all(&paths.work_dir);
        let _ = std::fs::create_dir_all(&paths.log_dir);
        let log_path = paths.log_dir.join("sidecar.log");
        let shell_log_path = paths.log_dir.join("shell.log");
        let cuda_dir = crate::acceleration::installed_cuda_dir(app);

        let (candidate, candidate_err) = match resolved_sidecar_candidate(app) {
            Ok(path) => (Some(path), None),
            Err(err) => (None, Some(err)),
        };
        let executable_str = candidate
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned());
        let executable_exists = candidate.as_ref().is_some_and(|path| path.is_file());

        if !executable_exists {
            let detail = match (&candidate, candidate_err) {
                (Some(path), _) => format!(
                    "Bundled engine not found at {}; using fallback http://127.0.0.1:{FALLBACK_SIDECAR_PORT}.",
                    path.display()
                ),
                (None, Some(err)) => format!(
                    "{err}; using fallback http://127.0.0.1:{FALLBACK_SIDECAR_PORT}."
                ),
                (None, None) => {
                    format!("Using fallback http://127.0.0.1:{FALLBACK_SIDECAR_PORT}.")
                }
            };
            let snapshot = {
                let mut inner = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let next_gen = inner.snapshot.generation + 1;
                inner.stopping = false;
                inner.snapshot = SidecarSnapshot {
                    phase: SidecarPhase::Missing,
                    url: Some(format!("http://127.0.0.1:{FALLBACK_SIDECAR_PORT}")),
                    port: Some(FALLBACK_SIDECAR_PORT),
                    token: None,
                    generation: next_gen,
                    executable: executable_str,
                    executable_exists: false,
                    startup_ms: None,
                    exit_code: None,
                    error: Some(detail.clone()),
                    recent_output: Vec::new(),
                    log_path: log_path.to_string_lossy().into_owned(),
                    shell_log_path: shell_log_path.to_string_lossy().into_owned(),
                };
                inner.snapshot.clone()
            };
            eprintln!("[tafseer] {detail}");
            append_shell_log(&shell_log_path, &detail);
            let _ = app.emit(SIDECAR_STATUS_EVENT, &snapshot);
            return snapshot;
        }

        let executable = candidate.expect("executable_exists checked");
        let auth_token = generate_auth_token();
        let mut command = app
            .shell()
            .command(&executable)
            .env("TAFSEER_HOST", "127.0.0.1")
            .env("TAFSEER_PORT", "0")
            .env("TAFSEER_AUTH_TOKEN", &auth_token)
            .env("PYTHONUNBUFFERED", "1")
            // The sidecar watches this PID and exits if the shell dies without
            // running its shutdown handler (crash / Task Manager "End task").
            .env("TAFSEER_PARENT_PID", std::process::id().to_string())
            .env("TAFSEER_FONTS_DIR", paths.fonts_dir.as_os_str())
            .env("TAFSEER_WORK_DIR", paths.work_dir.as_os_str())
            .env("TAFSEER_LOG_DIR", paths.log_dir.as_os_str())
            // Kill the whole job object on Windows so FFmpeg/Whisper children die too.
            .set_process_group(true)
            .kill_on_drop(true);

        if let Some(ref dir) = cuda_dir {
            command = command.env("TAFSEER_CUDA_DIR", dir.as_os_str());
        }

        match command.spawn() {
            Ok((events, child)) => {
                let pid = child.pid();
                let job = SidecarJobObject::create();
                if let Some(ref job_obj) = job {
                    if !job_obj.assign_pid(pid) {
                        let msg = format!(
                            "warning: could not attach {SIDECAR_EXE} (pid {pid}) to job object"
                        );
                        eprintln!("[tafseer] {msg}");
                        append_shell_log(&shell_log_path, &msg);
                    }
                }
                let (my_gen, snapshot) = {
                    let mut inner = self
                        .inner
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let next_gen = inner.snapshot.generation + 1;
                    inner.stopping = false;
                    inner.child = Some(child);
                    inner.job_object = job;
                    inner.snapshot = SidecarSnapshot {
                        phase: SidecarPhase::Starting,
                        url: None,
                        port: None,
                        token: Some(auth_token.clone()),
                        generation: next_gen,
                        executable: executable_str,
                        executable_exists: true,
                        startup_ms: None,
                        exit_code: None,
                        error: None,
                        recent_output: Vec::new(),
                        log_path: log_path.to_string_lossy().into_owned(),
                        shell_log_path: shell_log_path.to_string_lossy().into_owned(),
                    };
                    (next_gen, inner.snapshot.clone())
                };
                append_shell_log(
                    &shell_log_path,
                    &format!(
                        "spawned {SIDECAR_EXE} (gen={my_gen}, pid={pid}, cuda={})",
                        cuda_dir.as_ref().map_or("none", |_| "pack")
                    ),
                );
                let _ = app.emit(SIDECAR_STATUS_EVENT, &snapshot);
                self.spawn_monitor(app.clone(), events, my_gen, shell_log_path, auth_token);
                snapshot
            }
            Err(error) => {
                let detail = format!("Could not start {}: {error}", executable.display());
                let snapshot = {
                    let mut inner = self
                        .inner
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let next_gen = inner.snapshot.generation + 1;
                    inner.stopping = false;
                    inner.snapshot = SidecarSnapshot {
                        phase: SidecarPhase::SpawnError,
                        url: None,
                        port: None,
                        token: None,
                        generation: next_gen,
                        executable: executable_str,
                        executable_exists: true,
                        startup_ms: None,
                        exit_code: None,
                        error: Some(detail.clone()),
                        recent_output: Vec::new(),
                        log_path: log_path.to_string_lossy().into_owned(),
                        shell_log_path: shell_log_path.to_string_lossy().into_owned(),
                    };
                    inner.snapshot.clone()
                };
                eprintln!("[tafseer] {detail}");
                append_shell_log(&shell_log_path, &detail);
                let _ = app.emit(SIDECAR_STATUS_EVENT, &snapshot);
                snapshot
            }
        }
    }

    fn spawn_monitor(
        &self,
        app: tauri::AppHandle,
        mut events: tauri::async_runtime::Receiver<CommandEvent>,
        my_gen: u64,
        shell_log_path: PathBuf,
        auth_token: String,
    ) {
        let started_at = Instant::now();
        let timeout_secs = SIDECAR_HANDSHAKE_TIMEOUT.as_secs();

        tauri::async_runtime::spawn(async move {
            let mut ring = OutputRing::default();
            let mut ready_port: Option<u16> = None;
            let mut terminated_early: Option<Option<i32>> = None;
            let deadline = Instant::now() + SIDECAR_HANDSHAKE_TIMEOUT;

            while ready_port.is_none() && terminated_early.is_none() && Instant::now() < deadline {
                let recv = tokio::time::timeout(Duration::from_millis(200), events.recv()).await;
                match recv {
                    Ok(Some(CommandEvent::Stdout(line))) => {
                        let raw = String::from_utf8_lossy(&line);
                        let text = redact_token(&raw, Some(&auth_token));
                        eprintln!("[backend] {}", text.trim_end());
                        if let Some(port) = parse_ready_port(&raw) {
                            ready_port = Some(port);
                        }
                        if ring.push_chunk(&text) {
                            sync_startup_output(&app, my_gen, &ring);
                        }
                    }
                    Ok(Some(CommandEvent::Stderr(line))) => {
                        let raw = String::from_utf8_lossy(&line);
                        let text = redact_token(&raw, Some(&auth_token));
                        eprintln!("[backend] {}", text.trim_end());
                        if ring.push_chunk(&text) {
                            sync_startup_output(&app, my_gen, &ring);
                        }
                    }
                    Ok(Some(CommandEvent::Error(error))) => {
                        let safe = redact_token(&error, Some(&auth_token));
                        eprintln!("[backend] {safe}");
                        if ring.push_chunk(&safe) {
                            sync_startup_output(&app, my_gen, &ring);
                        }
                    }
                    Ok(Some(CommandEvent::Terminated(payload))) => {
                        eprintln!("[backend] exited (code: {:?})", payload.code);
                        terminated_early = Some(payload.code);
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        terminated_early = Some(None);
                    }
                    Err(_) => {}
                }
            }

            let elapsed_ms = started_at.elapsed().as_millis() as u64;

            if let Some(port) = ready_port {
                let ready_snapshot = {
                    let Some(state) = app.try_state::<crate::SidecarState>() else {
                        return;
                    };
                    let mut inner = state
                        .sidecar
                        .inner
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if inner.snapshot.generation != my_gen || inner.stopping {
                        None
                    } else {
                        inner.snapshot.phase = SidecarPhase::Ready;
                        inner.snapshot.port = Some(port);
                        inner.snapshot.url = Some(format!("http://127.0.0.1:{port}"));
                        inner.snapshot.startup_ms = Some(elapsed_ms);
                        inner.snapshot.exit_code = None;
                        inner.snapshot.error = None;
                        inner.snapshot.recent_output.clear();
                        Some(inner.snapshot.clone())
                    }
                };
                if let Some(snapshot) = ready_snapshot {
                    append_shell_log(
                        &shell_log_path,
                        &format!(
                            "ready (gen={my_gen}, port={port}, startup_ms={elapsed_ms})"
                        ),
                    );
                    let _ = app.emit(SIDECAR_STATUS_EVENT, &snapshot);
                }

                // Keep draining stdout/stderr so the child never blocks on a full pipe,
                // and surface unexpected runtime crashes to the UI.
                let mut exit_code: Option<i32> = None;
                while let Some(event) = events.recv().await {
                    match event {
                        CommandEvent::Stdout(line) => {
                            let safe = redact_token(&String::from_utf8_lossy(&line), Some(&auth_token));
                            eprintln!("[backend] {}", safe.trim_end());
                        }
                        CommandEvent::Stderr(line) => {
                            let safe = redact_token(&String::from_utf8_lossy(&line), Some(&auth_token));
                            eprintln!("[backend] {}", safe.trim_end());
                        }
                        CommandEvent::Error(error) => {
                            eprintln!("[backend] {}", redact_token(&error, Some(&auth_token)));
                        }
                        CommandEvent::Terminated(payload) => {
                            eprintln!("[backend] exited (code: {:?})", payload.code);
                            exit_code = payload.code;
                            break;
                        }
                        _ => {}
                    }
                }
                mark_exited_and_cleanup(
                    &app,
                    my_gen,
                    &shell_log_path,
                    exit_code,
                    None,
                    None,
                    format_exit_error(exit_code),
                );
                return;
            }

            if let Some(code) = terminated_early {
                let detail = format_startup_exit_error(code);
                append_shell_log(
                    &shell_log_path,
                    &format!("exited before ready (gen={my_gen}, code={code:?}, ms={elapsed_ms})"),
                );
                mark_exited_and_cleanup(
                    &app,
                    my_gen,
                    &shell_log_path,
                    code,
                    Some(elapsed_ms),
                    Some(ring.to_vec()),
                    detail,
                );
                return;
            }

            // Handshake timeout (120 s).
            let timeout_error = format!(
                "The processing engine did not finish starting within {timeout_secs}s."
            );
            append_shell_log(
                &shell_log_path,
                &format!("handshake timeout (gen={my_gen}, ms={elapsed_ms})"),
            );
            let (snapshot, child_to_kill, job_to_drop) = {
                let Some(state) = app.try_state::<crate::SidecarState>() else {
                    return;
                };
                let mut inner = state
                    .sidecar
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if inner.snapshot.generation != my_gen || inner.stopping {
                    (None, None, None)
                } else {
                    let child = inner.child.take();
                    let job = inner.job_object.take();
                    inner.snapshot.phase = SidecarPhase::Timeout;
                    inner.snapshot.url = None;
                    inner.snapshot.port = None;
                    inner.snapshot.token = None;
                    inner.snapshot.startup_ms = Some(elapsed_ms);
                    inner.snapshot.exit_code = None;
                    inner.snapshot.recent_output = ring.to_vec();
                    inner.snapshot.error = Some(timeout_error.clone());
                    (Some(inner.snapshot.clone()), child, job)
                }
            };
            if let Some(child) = child_to_kill {
                let _ = child.kill();
            }
            drop(job_to_drop);
            if let Some(snapshot) = snapshot {
                let _ = app.emit(SIDECAR_STATUS_EVENT, &snapshot);
            }
        });
    }
}

fn sync_startup_output(app: &tauri::AppHandle, my_gen: u64, ring: &OutputRing) {
    let Some(state) = app.try_state::<crate::SidecarState>() else {
        return;
    };
    let mut inner = state
        .sidecar
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if inner.snapshot.generation == my_gen
        && !inner.stopping
        && inner.snapshot.phase == SidecarPhase::Starting
    {
        inner.snapshot.recent_output = ring.to_vec();
    }
}

fn mark_exited_and_cleanup(
    app: &tauri::AppHandle,
    my_gen: u64,
    shell_log_path: &Path,
    exit_code: Option<i32>,
    startup_ms: Option<u64>,
    recent_output: Option<Vec<String>>,
    error: String,
) {
    let (snapshot, child_to_drop, job_to_drop) = {
        let Some(state) = app.try_state::<crate::SidecarState>() else {
            return;
        };
        let mut inner = state
            .sidecar
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inner.snapshot.generation != my_gen || inner.stopping {
            (None, None, None)
        } else {
            let child = inner.child.take();
            let job = inner.job_object.take();
            inner.snapshot.phase = SidecarPhase::Exited;
            inner.snapshot.url = None;
            inner.snapshot.port = None;
            inner.snapshot.token = None;
            inner.snapshot.exit_code = exit_code;
            if let Some(ms) = startup_ms {
                inner.snapshot.startup_ms = Some(ms);
            }
            if let Some(lines) = recent_output {
                inner.snapshot.recent_output = lines;
            }
            inner.snapshot.error = Some(error.clone());
            (Some(inner.snapshot.clone()), child, job)
        }
    };
    drop(child_to_drop);
    drop(job_to_drop);
    if let Some(snapshot) = snapshot {
        append_shell_log(
            shell_log_path,
            &format!("exited (gen={my_gen}, code={exit_code:?}): {error}"),
        );
        let _ = app.emit(SIDECAR_STATUS_EVENT, &snapshot);
    }
}

fn format_startup_exit_error(exit_code: Option<i32>) -> String {
    match exit_code {
        Some(code) => format!(
            "The processing engine stopped during startup (exit code {code}). Click Retry, or check sidecar.log."
        ),
        None => "The processing engine stopped during startup. Click Retry, or check sidecar.log."
            .to_string(),
    }
}

fn format_exit_error(exit_code: Option<i32>) -> String {
    match exit_code {
        Some(code) => {
            format!("The processing engine exited unexpectedly (exit code {code}). Click Retry to restart it.")
        }
        None => "The processing engine exited unexpectedly. Click Retry to restart it."
            .to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        append_shell_log, initialization_script_for_snapshot, parse_ready_port,
        should_respawn_on_restart, OutputRing, SidecarPhase, SidecarSnapshot,
        OUTPUT_LINE_MAX_CHARS, OUTPUT_RING_MAX_LINES, SHELL_LOG_MAX_BYTES,
    };
    use std::path::Path;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn sample_snapshot(phase: SidecarPhase, url: Option<&str>) -> SidecarSnapshot {
        SidecarSnapshot {
            phase,
            url: url.map(str::to_string),
            port: None,
            token: None,
            generation: 1,
            executable: None,
            executable_exists: true,
            startup_ms: None,
            exit_code: None,
            error: None,
            recent_output: Vec::new(),
            log_path: "sidecar.log".to_string(),
            shell_log_path: "shell.log".to_string(),
        }
    }

    #[test]
    fn parse_ready_port_handles_valid_crlf_and_invalid_lines() {
        assert_eq!(parse_ready_port("TAFSEER_SIDECAR_READY:port=53345\r\n"), Some(53345));
        assert_eq!(
            parse_ready_port("booting...\n  TAFSEER_SIDECAR_READY:port=51234  \n"),
            Some(51234)
        );
        assert_eq!(parse_ready_port("TAFSEER_SIDECAR_READY:port=0\n"), None);
        assert_eq!(parse_ready_port("TAFSEER_SIDECAR_READY:port=abc\n"), None);
        assert_eq!(parse_ready_port("INFO: Application startup complete."), None);
    }

    #[test]
    fn output_ring_caps_lines_skips_marker_and_truncates_utf8_safely() {
        let mut ring = OutputRing::default();
        ring.push_chunk("TAFSEER_SIDECAR_READY:port=52000\n   \n");
        assert!(ring.to_vec().is_empty());

        let long_thai = "ทดสอบภาษาไทยและالعربية ".repeat(30);
        ring.push_chunk(&long_thai);
        let lines = ring.to_vec();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].chars().count(), OUTPUT_LINE_MAX_CHARS);

        for idx in 0..35 {
            ring.push_chunk(&format!("line-{idx}"));
        }
        let capped = ring.to_vec();
        assert_eq!(capped.len(), OUTPUT_RING_MAX_LINES);
        assert_eq!(capped.first().map(String::as_str), Some("line-11"));
        assert_eq!(capped.last().map(String::as_str), Some("line-34"));
    }

    #[test]
    fn initialization_script_sets_pending_without_fallback_when_starting() {
        let starting = sample_snapshot(SidecarPhase::Starting, None);
        let script = initialization_script_for_snapshot(&starting);
        assert!(script.contains("__TAFSEER_SIDECAR_PENDING__ = true"));
        assert!(!script.contains("__TAFSEER_SIDECAR_URL__"));

        let ready = sample_snapshot(SidecarPhase::Ready, Some("http://127.0.0.1:52378"));
        let ready_script = initialization_script_for_snapshot(&ready);
        assert!(ready_script.contains("window.__TAFSEER_SIDECAR_URL__ = \"http://127.0.0.1:52378\""));
        assert!(ready_script.contains("__TAFSEER_SIDECAR_PENDING__ = false"));

        let failed = sample_snapshot(SidecarPhase::Timeout, None);
        let failed_script = initialization_script_for_snapshot(&failed);
        assert!(!failed_script.contains("__TAFSEER_SIDECAR_URL__"));
        assert!(failed_script.contains("__TAFSEER_SIDECAR_PENDING__ = false"));

        let mut authed = sample_snapshot(SidecarPhase::Starting, None);
        authed.token = Some("abc123".to_string());
        let authed_script = initialization_script_for_snapshot(&authed);
        assert!(authed_script.contains("window.__TAFSEER_SIDECAR_TOKEN__ = \"abc123\""));
    }

    #[test]
    fn should_respawn_never_kills_starting_or_ready_sidecar() {
        assert!(!should_respawn_on_restart(SidecarPhase::Starting));
        assert!(!should_respawn_on_restart(SidecarPhase::Ready));
        assert!(should_respawn_on_restart(SidecarPhase::Missing));
        assert!(should_respawn_on_restart(SidecarPhase::SpawnError));
        assert!(should_respawn_on_restart(SidecarPhase::Exited));
        assert!(should_respawn_on_restart(SidecarPhase::Timeout));
    }

    #[test]
    fn append_shell_log_creates_and_rotates_over_limit() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "tafseer-shell-log-test-{}-{unique}",
            std::process::id()
        ));
        let log_path = dir.join("logs").join("shell.log");
        append_shell_log(&log_path, "first entry");
        assert!(log_path.is_file());
        assert!(std::fs::read_to_string(&log_path)
            .unwrap()
            .contains("first entry"));

        let oversized = vec![b'x'; SHELL_LOG_MAX_BYTES as usize + 16];
        std::fs::write(&log_path, oversized).unwrap();
        append_shell_log(&log_path, "rotated entry");

        let backup = Path::new(&format!("{}.1", log_path.display())).to_path_buf();
        assert!(backup.is_file());
        let current = std::fs::read_to_string(&log_path).unwrap();
        assert!(current.contains("rotated entry"));
        assert!(!current.contains("xxxx"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
