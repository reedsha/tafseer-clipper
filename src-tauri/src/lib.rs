//! Tauri v2 desktop shell for Tafseer Clipper.
//!
//! Per `AGENTS.md` §3 the Rust side owns exactly five things:
//! the window lifecycle, spawning/pinging the Python sidecar, injecting the
//! renderer's boot configuration, terminating the sidecar on exit, and
//! provisioning the optional GPU acceleration pack. Every piece of application
//! logic lives in the React renderer and in the FastAPI sidecar — nothing here
//! does business work.

mod acceleration;
mod job_object;
mod secrets;
mod session_bundle;
mod session_store;
mod sidecar;

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{Emitter, Manager, WindowEvent};
use tauri_plugin_fs::FsExt;
use tauri_plugin_opener::OpenerExt;

use sidecar::sidecar_paths;

/// Window label declared in `tauri.conf.json` and targeted by the capability.
const MAIN_WINDOW_LABEL: &str = "main";

/// Process-wide handle to the managed sidecar and the tray that keeps it alive
/// while the window is hidden.
pub(crate) struct SidecarState {
    pub(crate) sidecar: sidecar::SidecarManager,
    /// Kept so `set_running_jobs` can refresh the tooltip.
    tray: Mutex<Option<TrayIcon>>,
    /// Number of tasks the renderer reports as running; drives the close dialog
    /// and the tray tooltip.
    running_jobs: AtomicUsize,
    /// Number of session saves the renderer reports as in flight; a close
    /// request waits for them the same way it waits for running tasks.
    pending_saves: AtomicUsize,
}

/// Resolve the base data directory, preferring the Windows `%LOCALAPPDATA%`
/// environment variable and falling back to Tauri's path resolver.
pub(crate) fn local_app_data_dir(app: &tauri::AppHandle) -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| app.path().local_data_dir().ok())
        .unwrap_or_else(|| std::env::temp_dir().join("tafseer-clipper"))
}

/// Remove Windows extended-length verbatim path prefixes (`\\?\`, `\\?\UNC\`)
/// returned by `std::fs::canonicalize` so OS shell/Python consumers receive
/// standard paths.
pub(crate) fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(raw) = path.to_str() {
            if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{unc}"));
            }
            if let Some(stripped) = raw.strip_prefix(r"\\?\") {
                return PathBuf::from(stripped);
            }
        }
    }
    path
}

/// Terminate the sidecar once, if it is still running. Idempotent.
fn stop_sidecar(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<SidecarState>() else {
        return;
    };
    state.sidecar.stop();
}

/// Bring the main window back from the tray.
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Running task count and in-flight save count, as last reported by the renderer.
fn pending_counts(app: &tauri::AppHandle) -> (usize, usize) {
    app.try_state::<SidecarState>()
        .map(|state| {
            (
                state.running_jobs.load(Ordering::SeqCst),
                state.pending_saves.load(Ordering::SeqCst),
            )
        })
        .unwrap_or((0, 0))
}

/// Tray "Stop tasks & quit": reuse the same close dialog when work is running or
/// saves are pending so the user makes the same explicit choice, otherwise quit
/// immediately.
fn request_quit(app: &tauri::AppHandle) {
    let (jobs, saves) = pending_counts(app);
    if jobs > 0 {
        show_main_window(app);
    }
    if jobs > 0 || saves > 0 {
        if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            let _ = window.emit("app://close-requested", jobs);
        }
    } else {
        stop_sidecar(app);
        app.exit(0);
    }
}

const MAX_LEGACY_TAFSEER_FILES: usize = 256;
const MAX_LEGACY_TAFSEER_BYTES: u64 = 50 * 1024 * 1024;

const ALLOWED_MEDIA_EXTENSIONS: &[&str] = &[
    "mp4", "mov", "mkv", "webm", "avi", "m4v", "mp3", "wav", "m4a", "flac", "aac", "ogg", "png",
    "jpg", "jpeg", "webp", "gif",
];

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyFolderEntry {
    name: String,
    path: String,
    text: String,
}

/// Read top-level non-symlink `.tafseer` files from a legacy project folder
/// without expanding the webview's filesystem scope or creating directories.
#[tauri::command]
async fn read_legacy_tafseer_folder(folder_path: String) -> Result<Vec<LegacyFolderEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = PathBuf::from(&folder_path);
        if !dir.is_absolute() {
            return Err("Legacy project folder path must be absolute.".to_string());
        }
        let meta = std::fs::symlink_metadata(&dir)
            .map_err(|e| format!("Could not inspect {}: {e}", dir.display()))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("Legacy project folder must be an existing directory.".to_string());
        }
        let read_dir = std::fs::read_dir(&dir)
            .map_err(|e| format!("Could not read {}: {e}", dir.display()))?;
        let mut results = Vec::new();
        for entry in read_dir {
            if results.len() >= MAX_LEGACY_TAFSEER_FILES {
                break;
            }
            let Ok(entry) = entry else {
                continue;
            };
            let path = entry.path();
            let ext_ok = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("tafseer"));
            if !ext_ok {
                continue;
            }
            let Ok(file_meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if file_meta.file_type().is_symlink() || !file_meta.is_file() {
                continue;
            }
            if file_meta.len() > MAX_LEGACY_TAFSEER_BYTES {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
                continue;
            };
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            results.push(LegacyFolderEntry {
                name,
                path: path.to_string_lossy().into_owned(),
                text,
            });
        }
        Ok(results)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Grant asset-protocol read access to a single existing non-symlink media file.
#[tauri::command]
fn allow_media_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.is_absolute() {
        return Err("Media path must be absolute.".to_string());
    }
    let meta = std::fs::symlink_metadata(&target)
        .map_err(|e| format!("Could not inspect media file: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Media path must be a regular file.".to_string());
    }
    let ext_ok = target
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ALLOWED_MEDIA_EXTENSIONS
                .iter()
                .any(|allowed| ext.eq_ignore_ascii_case(allowed))
        });
    if !ext_ok {
        return Err("Unsupported media file extension.".to_string());
    }
    let canonical = std::fs::canonicalize(&target)
        .map_err(|e| format!("Could not resolve media file: {e}"))?;
    app.asset_protocol_scope()
        .allow_file(&canonical)
        .map_err(|e| e.to_string())
}

/// Open an existing directory in the OS file manager (directories only).
#[tauri::command]
fn open_directory_in_shell(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.is_absolute() {
        return Err("Directory path must be absolute.".to_string());
    }
    let canonical = std::fs::canonicalize(&target)
        .map_err(|e| format!("Could not resolve directory: {e}"))?;
    if !canonical.is_dir() {
        return Err("Only existing directories can be opened.".to_string());
    }
    app.opener()
        .open_path(
            strip_windows_verbatim(canonical)
                .to_string_lossy()
                .into_owned(),
            None::<String>,
        )
        .map_err(|e| e.to_string())
}

/// Delete a single imported `.ttf`/`.otf` file inside the app's fonts directory.
#[tauri::command]
async fn delete_imported_font(app: tauri::AppHandle, file_path: String) -> Result<(), String> {
    let fonts_dir = sidecar_paths(&app).fonts_dir;
    tauri::async_runtime::spawn_blocking(move || {
        let canon_fonts = std::fs::canonicalize(&fonts_dir)
            .map_err(|e| format!("Fonts directory is unavailable: {e}"))?;
        let target = PathBuf::from(&file_path);
        let meta = std::fs::symlink_metadata(&target)
            .map_err(|e| format!("Font file is unavailable: {e}"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("Font path must be a regular file.".to_string());
        }
        let canon_file = std::fs::canonicalize(&target)
            .map_err(|e| format!("Could not resolve font file: {e}"))?;
        if !canon_file.starts_with(&canon_fonts) {
            return Err("Refusing to delete a file outside the fonts directory.".to_string());
        }
        let ext_ok = canon_file
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                session_bundle::ALLOWED_FONT_EXTENSIONS
                    .iter()
                    .any(|allowed| ext.eq_ignore_ascii_case(allowed))
            });
        if !ext_ok {
            return Err("Only .ttf and .otf font files can be deleted.".to_string());
        }
        std::fs::remove_file(&canon_file).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn nearest_canonical_ancestor(path: &Path) -> Option<PathBuf> {
    let mut current = path.parent();
    while let Some(dir) = current {
        if let Ok(canon) = std::fs::canonicalize(dir) {
            return Some(canon);
        }
        current = dir.parent();
    }
    None
}

fn is_under_allowed_base(app: &tauri::AppHandle, target: &Path) -> bool {
    let Some(ancestor) = nearest_canonical_ancestor(target) else {
        return false;
    };
    let candidates = [
        Some(local_app_data_dir(app)),
        app.path().local_data_dir().ok(),
        app.path().app_data_dir().ok(),
        app.path().data_dir().ok(),
        app.path().config_dir().ok(),
        app.path().home_dir().ok(),
        app.path().document_dir().ok(),
    ];
    candidates
        .into_iter()
        .flatten()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .any(|root| ancestor.starts_with(root))
}

fn validate_atomic_project_path(app: &tauri::AppHandle, path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("Project file path must be absolute".to_string());
    }
    for component in path.components() {
        match component {
            Component::ParentDir | Component::CurDir => {
                return Err(
                    "Relative path traversal is not permitted in project paths".to_string()
                );
            }
            Component::Normal(part) => {
                if part.to_string_lossy().contains(':') {
                    return Err("Colons are not permitted in project paths".to_string());
                }
            }
            _ => {}
        }
    }
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err("Symlinks are not permitted as atomic project targets".to_string());
        }
    }
    let ext_ok = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("tafseer"));
    if !ext_ok {
        return Err("Atomic project writes are limited to .tafseer files".to_string());
    }
    if app.fs_scope().is_allowed(path) || is_under_allowed_base(app, path) {
        return Ok(());
    }
    Err(format!(
        "Access denied: {} is outside the allowed project scope",
        path.display()
    ))
}

fn validate_bundle_target_path(app: &tauri::AppHandle, path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("Bundle output path must be absolute".to_string());
    }
    for component in path.components() {
        match component {
            Component::ParentDir | Component::CurDir => {
                return Err(
                    "Relative path traversal is not permitted in bundle paths".to_string()
                );
            }
            Component::Normal(part) => {
                if part.to_string_lossy().contains(':') {
                    return Err("Colons are not permitted in bundle paths".to_string());
                }
            }
            _ => {}
        }
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !file_name.ends_with(".tafseer.zip") {
        return Err("Bundle output path must end in .tafseer.zip".to_string());
    }
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err("Symlinks are not permitted as bundle output targets".to_string());
        }
    }
    if app.fs_scope().is_allowed(path) || is_under_allowed_base(app, path) {
        return Ok(());
    }
    Err(format!(
        "Access denied: {} is outside the allowed export scope",
        path.display()
    ))
}

fn atomic_replace_file(target: &Path, contents: &str) -> Result<(), String> {
    session_store::atomic_write(target, contents.as_bytes(), false)
}

const MAX_CLIPBOARD_ASSET_BYTES: usize = 50 * 1024 * 1024;
const MAX_SESSION_ASSET_FILE_BYTES: u64 = 500 * 1024 * 1024;

fn sanitize_asset_project_id(project_id: &str) -> String {
    let cleaned: String = project_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "default".to_string()
    } else {
        cleaned
    }
}

#[cfg(windows)]
fn read_clipboard_hdrop_paths() -> Result<Vec<String>, String> {
    #[link(name = "user32")]
    unsafe extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut core::ffi::c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> *mut core::ffi::c_void;
    }
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn DragQueryFileW(
            hdrop: *mut core::ffi::c_void,
            i_file: u32,
            lpsz_file: *mut u16,
            cch: u32,
        ) -> u32;
    }
    const CF_HDROP: u32 = 15;
    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            // SAFETY: Paired with a successful `OpenClipboard` call.
            unsafe {
                CloseClipboard();
            }
        }
    }
    // SAFETY: `null_mut()` opens the clipboard for the current task.
    if unsafe { OpenClipboard(core::ptr::null_mut()) } == 0 {
        return Ok(Vec::new());
    }
    let _guard = ClipboardGuard;
    // SAFETY: Clipboard is open; `CF_HDROP` returns an HDROP handle when files are copied.
    let hdrop = unsafe { GetClipboardData(CF_HDROP) };
    if hdrop.is_null() {
        return Ok(Vec::new());
    }
    // SAFETY: `u32::MAX` with null buffer queries the dropped file count.
    let count = unsafe { DragQueryFileW(hdrop, u32::MAX, core::ptr::null_mut(), 0) };
    let mut paths = Vec::with_capacity(count as usize);
    for index in 0..count {
        // SAFETY: Null buffer queries UTF-16 character length excluding NUL.
        let len = unsafe { DragQueryFileW(hdrop, index, core::ptr::null_mut(), 0) };
        if len == 0 {
            continue;
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        // SAFETY: `buf` has capacity `len + 1` UTF-16 code units.
        let copied = unsafe { DragQueryFileW(hdrop, index, buf.as_mut_ptr(), len + 1) };
        if copied > 0 {
            paths.push(String::from_utf16_lossy(&buf[..copied as usize]));
        }
    }
    Ok(paths)
}

#[cfg(not(windows))]
fn read_clipboard_hdrop_paths() -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

/// Read copied Explorer file paths (CF_HDROP) on Ctrl+V in the desktop app.
#[tauri::command]
fn read_clipboard_file_paths() -> Result<Vec<String>, String> {
    read_clipboard_hdrop_paths()
}

/// Write a `.tafseer` snapshot via a sibling temp file, fsync, and atomic replace.
#[tauri::command]
fn write_project_file_atomic(
    app: tauri::AppHandle,
    path: String,
    contents: String,
) -> Result<(), String> {
    let target = PathBuf::from(&path);
    validate_atomic_project_path(&app, &target)?;
    atomic_replace_file(&target, &contents)
}

/// `<appLocalData>/projects`, the only folder the session commands may write to.
fn session_projects_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("projects"))
        .map_err(|e| e.to_string())
}

/// Renderer → shell: atomically write a session JSON file (`session.tafseer`,
/// `transcript.json`, `index.json`, `storage.json`). With `keep_backup`, the
/// previous version is kept as `<name>.bak`.
#[tauri::command]
fn write_session_text_atomic(
    app: tauri::AppHandle,
    path: String,
    contents: String,
    keep_backup: bool,
) -> Result<(), String> {
    let root = session_projects_root(&app)?;
    let target = PathBuf::from(&path);
    session_store::validate_session_path(&root, &target, session_store::SESSION_TEXT_EXTENSIONS)?;
    session_store::atomic_write(&target, contents.as_bytes(), keep_backup)
}

/// Renderer → shell: atomically write a session binary file (`peaks.bin`).
#[tauri::command]
async fn write_session_bytes_atomic(
    app: tauri::AppHandle,
    path: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let root = session_projects_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = PathBuf::from(&path);
        session_store::validate_session_path(
            &root,
            &target,
            session_store::SESSION_BINARY_EXTENSIONS,
        )?;
        session_store::atomic_write(&target, &bytes, false)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The extension of an imported media file, or an error naming the problem.
fn normalize_insert_asset_extension(extension: &str) -> Result<&'static str, String> {
    let cleaned = extension
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    session_bundle::INSERT_ASSET_EXTENSIONS
        .iter()
        .find(|candidate| **candidate == cleaned)
        .copied()
        .ok_or_else(|| format!("Unsupported media format: {cleaned}"))
}

/// Validate a session id before turning it into a folder under `projects/`.
fn validated_session_dir(root: &Path, session_id: &str) -> Result<PathBuf, String> {
    let safe = sanitize_asset_project_id(session_id);
    if session_id.is_empty() || safe != session_id {
        return Err("Session id cannot be used as a folder name".to_string());
    }
    Ok(root.join(safe))
}

/// The `assets` folder of one session, inside the projects root.
fn session_assets_dir(app: &tauri::AppHandle, project_id: &str) -> Result<PathBuf, String> {
    let root = session_projects_root(app)?;
    Ok(validated_session_dir(&root, project_id)?.join("assets"))
}

/// A file name for an imported asset: readable, unique, and safe on disk.
fn asset_file_name(suggested: &str, extension: &str) -> String {
    let stem = Path::new(suggested)
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("asset")
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .take(48)
        .collect::<String>();
    let stem = if stem.is_empty() {
        "asset".to_string()
    } else {
        stem
    };
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{stem}-{nanos}-{}.{extension}", std::process::id())
}

/// Renderer → shell: import media bytes into the session's `assets` folder.
/// Returns the path relative to the session folder (`assets/<name>`).
#[tauri::command]
async fn import_session_asset(
    app: tauri::AppHandle,
    project_id: String,
    bytes: Vec<u8>,
    suggested_name: String,
) -> Result<String, String> {
    let dir = session_assets_dir(&app, &project_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        if bytes.is_empty() {
            return Err("The media file is empty".to_string());
        }
        if bytes.len() > MAX_CLIPBOARD_ASSET_BYTES {
            return Err("The media file exceeds the 50 MB limit".to_string());
        }
        let extension = normalize_insert_asset_extension(
            Path::new(&suggested_name)
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or(""),
        )?;
        let file_name = asset_file_name(&suggested_name, extension);
        session_store::atomic_write(&dir.join(&file_name), &bytes, false)?;
        Ok(format!("assets/{file_name}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Renderer → shell: copy a media file from disk into the session's `assets`
/// folder. Returns the path relative to the session folder.
#[tauri::command]
async fn import_session_asset_file(
    app: tauri::AppHandle,
    project_id: String,
    source_path: String,
) -> Result<String, String> {
    let dir = session_assets_dir(&app, &project_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let source = PathBuf::from(&source_path);
        if !source.is_absolute() {
            return Err("The selected media path must be absolute".to_string());
        }
        let extension = normalize_insert_asset_extension(
            source
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or(""),
        )?;
        let symlink_meta =
            std::fs::symlink_metadata(&source).map_err(|error| error.to_string())?;
        if symlink_meta.file_type().is_symlink() || !symlink_meta.is_file() {
            return Err("The selected media path is not a regular file".to_string());
        }
        let metadata = std::fs::metadata(&source).map_err(|error| error.to_string())?;
        if metadata.len() == 0 {
            return Err("The media file is empty".to_string());
        }
        if metadata.len() > MAX_SESSION_ASSET_FILE_BYTES {
            return Err("The media file exceeds the 500 MB limit".to_string());
        }
        let file_name = asset_file_name(
            source
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("asset"),
            extension,
        );
        session_store::atomic_copy_file(&source, &dir.join(&file_name))?;
        Ok(format!("assets/{file_name}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The font files that travel with a session.
///
/// Only `.ttf`/`.otf` files inside `fonts_dir` are accepted and deduplicated by
/// file name, so a session bundle can never exfiltrate unrelated files.
fn collect_font_files(
    font_paths: &[String],
    fonts_dir: &Path,
) -> Vec<session_bundle::BundleFile> {
    let Ok(fonts_root) = std::fs::canonicalize(fonts_dir) else {
        return Vec::new();
    };
    let mut by_name = std::collections::BTreeMap::new();
    for path in font_paths {
        let Ok(canon) = std::fs::canonicalize(path) else {
            continue;
        };
        if !canon.starts_with(&fonts_root) || !canon.is_file() {
            continue;
        }
        let ext_ok = canon
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                session_bundle::ALLOWED_FONT_EXTENSIONS
                    .iter()
                    .any(|allowed| ext.eq_ignore_ascii_case(allowed))
            });
        if !ext_ok {
            continue;
        }
        let Some(name) = canon
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string)
        else {
            continue;
        };
        by_name
            .entry(name.clone())
            .or_insert_with(|| session_bundle::BundleFile {
                source: canon,
                name,
            });
    }
    by_name.into_values().collect()
}

/// Renderer → shell: write a session bundle (`.tafseer.zip`).
///
/// The bundle carries the session's own files and the imported fonts its
/// styles reference, so the same subtitles render the same way on another
/// machine.
#[tauri::command]
async fn export_session_bundle(
    app: tauri::AppHandle,
    session_id: String,
    target_path: String,
    session_name: String,
    font_paths: Vec<String>,
) -> Result<(), String> {
    let target = PathBuf::from(&target_path);
    validate_bundle_target_path(&app, &target)?;
    let root = session_projects_root(&app)?;
    let session_dir = validated_session_dir(&root, &session_id)?;
    let fonts_dir = sidecar_paths(&app).fonts_dir;
    tauri::async_runtime::spawn_blocking(move || {
        if !session_dir.is_dir() {
            return Err("That session is no longer on disk.".to_string());
        }
        let canon_session_dir = std::fs::canonicalize(&session_dir)
            .map_err(|e| format!("Could not resolve session directory: {e}"))?;
        let gate = canon_session_dir.join("session.tafseer");
        if !gate.is_file() {
            return Err("That session has no saved state to export.".to_string());
        }

        let mut files = Vec::new();
        for entry in ["session.tafseer", "transcript.json", "peaks.bin"] {
            let path = canon_session_dir.join(entry);
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let Ok(canon_file) = std::fs::canonicalize(&path) else {
                continue;
            };
            if !canon_file.starts_with(&canon_session_dir) {
                continue;
            }
            files.push(session_bundle::BundleFile {
                source: canon_file,
                name: entry.to_string(),
            });
        }
        if !files.iter().any(|file| file.name == "session.tafseer") {
            return Err("That session has no saved state to export.".to_string());
        }
        // The session's own media travels with it.
        let assets = canon_session_dir.join("assets");
        if let Ok(assets_meta) = std::fs::symlink_metadata(&assets) {
            if !assets_meta.file_type().is_symlink() && assets_meta.is_dir() {
                if let Ok(entries) = std::fs::read_dir(&assets) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        let Ok(meta) = std::fs::symlink_metadata(&path) else {
                            continue;
                        };
                        if meta.file_type().is_symlink() || !meta.is_file() {
                            continue;
                        }
                        let Ok(canon_file) = std::fs::canonicalize(&path) else {
                            continue;
                        };
                        if !canon_file.starts_with(&canon_session_dir) {
                            continue;
                        }
                        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                            continue;
                        };
                        let ext_ok = path
                            .extension()
                            .and_then(|ext| ext.to_str())
                            .is_some_and(|ext| {
                                session_bundle::INSERT_ASSET_EXTENSIONS
                                    .iter()
                                    .any(|allowed| ext.eq_ignore_ascii_case(allowed))
                            });
                        if file_name.starts_with('.') || !ext_ok {
                            continue;
                        }
                        files.push(session_bundle::BundleFile {
                            source: canon_file,
                            name: format!("assets/{file_name}"),
                        });
                    }
                }
            }
        }

        let fonts = collect_font_files(&font_paths, &fonts_dir);
        let manifest = session_bundle::BundleManifest {
            app: "Tafseer Clipper".to_string(),
            schema_version: 2,
            session_id: session_id.clone(),
            name: session_name,
            fonts: fonts.iter().map(|font| font.name.clone()).collect(),
        };
        session_bundle::write_bundle(&target, &manifest, &files, &fonts)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// What an imported bundle brought in.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportedBundle {
    /// The session id inside the bundle.
    session_id: String,
    /// The session's display name.
    name: String,
    /// The font files that were installed.
    fonts: Vec<String>,
    /// The session files the bundle carried.
    files: Vec<String>,
}

/// Renderer → shell: read a session bundle and install it as a new session.
///
/// The bundle's session id is replaced with a fresh one, so importing the
/// same bundle twice does not overwrite the first import.
#[tauri::command]
async fn import_session_bundle(
    app: tauri::AppHandle,
    source_path: String,
) -> Result<ImportedBundle, String> {
    let root = session_projects_root(&app)?;
    let fonts_dir = sidecar_paths(&app).fonts_dir;
    tauri::async_runtime::spawn_blocking(move || {
        let source = PathBuf::from(&source_path);
        if !source.is_absolute() {
            return Err("Bundle path must be absolute.".to_string());
        }
        let lower_name = source
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !lower_name.ends_with(".tafseer.zip") {
            return Err("Only .tafseer.zip session bundles can be imported.".to_string());
        }
        let meta = std::fs::symlink_metadata(&source)
            .map_err(|error| format!("Could not inspect bundle: {error}"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("Bundle path must be a regular file.".to_string());
        }

        let mut bundle = session_bundle::read_bundle(&source)?;
        let session_id = uuid_v4();
        session_bundle::rewrite_gate_session_id(&mut bundle, &session_id)?;
        let session_dir = root.join(&session_id);
        session_bundle::write_into_session(&bundle, &session_dir)?;

        // The fonts are installed into the app's font directory, so the imported
        // session renders with the same faces. Their paths are returned so the
        // renderer can register them with the engine.
        let font_names = match session_bundle::write_fonts(&bundle, &fonts_dir) {
            Ok(names) => names,
            Err(error) => {
                let _ = std::fs::remove_dir_all(&session_dir);
                return Err(error);
            }
        };
        let fonts: Vec<String> = font_names
            .iter()
            .map(|name| fonts_dir.join(name).to_string_lossy().to_string())
            .collect();

        Ok(ImportedBundle {
            session_id,
            name: bundle.manifest.name.clone(),
            fonts,
            files: bundle.files.iter().map(|(name, _)| name.clone()).collect(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A fresh session id (RFC 4122 version 4 shape).
///
/// The id only has to be unique, so it is built from the clock, the process id
/// and an atomic counter. Two imports in the same millisecond still differ.
fn uuid_v4() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id().to_be_bytes();
    let mut bytes = [0u8; 16];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = ((nanos >> (index * 8)) & 0xff) as u8;
    }
    for index in 0..4 {
        bytes[4 + index] ^= pid[index];
    }
    bytes[8..16].copy_from_slice(&counter.to_be_bytes());
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Renderer → shell: how many tasks are running. Drives the close dialog and
/// the tray tooltip; cheap enough to call on every job transition.
#[tauri::command]
fn set_running_jobs(app: tauri::AppHandle, count: usize) {
    let Some(state) = app.try_state::<SidecarState>() else {
        return;
    };
    state.running_jobs.store(count, Ordering::SeqCst);
    let tooltip = if count == 0 {
        "Tafseer Clipper".to_string()
    } else {
        format!(
            "Tafseer Clipper — {count} task{} running",
            if count == 1 { "" } else { "s" }
        )
    };
    let tray = state
        .tray
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(tray) = tray.as_ref() {
        let _ = tray.set_tooltip(Some(tooltip.as_str()));
    }
}

/// Renderer → shell: how many session saves are in flight. A close request waits
/// for them the same way it waits for running tasks.
#[tauri::command]
fn set_pending_saves(app: tauri::AppHandle, count: usize) {
    let Some(state) = app.try_state::<SidecarState>() else {
        return;
    };
    state.pending_saves.store(count, Ordering::SeqCst);
}

/// Close dialog → shell: stop every task and exit.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    stop_sidecar(&app);
    app.exit(0);
}

/// Close dialog → shell: keep tasks alive with the window hidden in the tray.
#[tauri::command]
fn minimize_to_tray(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.hide();
    }
}

/// Renderer → shell: snapshot of the managed Python sidecar startup/lifecycle.
#[tauri::command]
fn sidecar_status(app: tauri::AppHandle) -> Option<sidecar::SidecarSnapshot> {
    app.try_state::<SidecarState>()
        .map(|state| state.sidecar.snapshot())
}

/// Renderer → shell: respawn the sidecar if it stopped or timed out. Never
/// disturbs a sidecar that is still starting or healthy.
#[tauri::command]
fn restart_sidecar(app: tauri::AppHandle) -> Option<sidecar::SidecarSnapshot> {
    app.try_state::<SidecarState>()
        .map(|state| state.sidecar.restart_if_stopped(&app))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            acceleration::acceleration_status,
            acceleration::download_acceleration_pack,
            read_legacy_tafseer_folder,
            allow_media_path,
            open_directory_in_shell,
            delete_imported_font,
            write_project_file_atomic,
            write_session_text_atomic,
            write_session_bytes_atomic,
            import_session_asset,
            import_session_asset_file,
            export_session_bundle,
            import_session_bundle,
            read_clipboard_file_paths,
            secrets::protect_secret,
            secrets::unprotect_secret,
            set_running_jobs,
            set_pending_saves,
            quit_app,
            minimize_to_tray,
            sidecar_status,
            restart_sidecar
        ])
        .setup(|app| {
            let paths = sidecar_paths(app.handle());
            let _ = std::fs::create_dir_all(&paths.fonts_dir);
            let _ = std::fs::create_dir_all(&paths.work_dir);
            let _ = std::fs::create_dir_all(&paths.log_dir);

            // A tray icon is the "keep running" affordance: closing with active
            // tasks can hide the window here while the sidecar finishes them.
            let show = tauri::menu::MenuItem::with_id(
                app,
                "show",
                "Show window",
                true,
                None::<&str>,
            )?;
            let quit = tauri::menu::MenuItem::with_id(
                app,
                "quit",
                "Stop tasks & quit",
                true,
                None::<&str>,
            )?;
            let menu = tauri::menu::Menu::with_items(app, &[&show, &quit])?;
            let icon = app
                .default_window_icon()
                .cloned()
                .ok_or("tauri.conf.json must declare a window icon")?;
            let tray = TrayIconBuilder::new()
                .icon(icon)
                .menu(&menu)
                .tooltip("Tafseer Clipper")
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "quit" => request_quit(app),
                    _ => {}
                })
                .build(app.handle())?;

            // Managed before spawning the sidecar or creating the window so both
            // the background stdout monitor and early renderer IPC calls always
            // find `SidecarState`.
            app.manage(SidecarState {
                sidecar: sidecar::SidecarManager::new(&paths),
                tray: Mutex::new(Some(tray)),
                running_jobs: AtomicUsize::new(0),
                pending_saves: AtomicUsize::new(0),
            });

            // Non-blocking startup: `backend.exe` boots in the background and
            // announces its ephemeral port via `sidecar://status`.
            let initial_snapshot = app.state::<SidecarState>().sidecar.start(app.handle());

            // The window is declared in `tauri.conf.json` with `create: false`
            // so it can be built here with the initialization script that
            // carries the initial sidecar state.
            let window_config = app
                .config()
                .app
                .windows
                .first()
                .cloned()
                .ok_or("tauri.conf.json must declare the main window")?;
            tauri::WebviewWindowBuilder::from_config(app.handle(), &window_config)
                .map_err(|error| format!("could not prepare the main window: {error}"))?
                .initialization_script(sidecar::initialization_script_for_snapshot(&initial_snapshot))
                .build()
                .map_err(|error| format!("could not create the main webview window: {error}"))?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != MAIN_WINDOW_LABEL {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    // Only intercept when there is work to lose (running tasks or
                    // session saves in flight); the renderer then asks whether to
                    // stop it or keep it in the tray.
                    let (jobs, saves) = pending_counts(window.app_handle());
                    if jobs > 0 || saves > 0 {
                        api.prevent_close();
                        let _ = window.emit("app://close-requested", jobs);
                    }
                }
                WindowEvent::Destroyed => stop_sidecar(window.app_handle()),
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the Tafseer Clipper shell");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            stop_sidecar(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{atomic_replace_file, collect_font_files, validated_session_dir};

    #[test]
    fn atomic_replace_creates_and_overwrites_without_temp_leftovers() {
        let dir = std::env::temp_dir().join(format!(
            "tafseer-atomic-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let target = dir.join("nested").join("project.tafseer");

        atomic_replace_file(&target, "{\"v\":1}").expect("initial atomic write");
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "{\"v\":1}");

        atomic_replace_file(&target, "{\"v\":2}").expect("overwrite atomic write");
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "{\"v\":2}");

        let leftovers: Vec<_> = std::fs::read_dir(target.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty(), "unexpected temp files left behind");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_font_files_confines_to_fonts_dir_and_deduplicates() {
        let dir = std::env::temp_dir().join(format!(
            "tafseer-font-collect-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let fonts_dir = dir.join("fonts");
        let outside_dir = dir.join("outside");
        std::fs::create_dir_all(&fonts_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let good = fonts_dir.join("Custom.ttf");
        let bad_ext = fonts_dir.join("notes.txt");
        let outside = outside_dir.join("Secret.ttf");
        std::fs::write(&good, b"ttf").unwrap();
        std::fs::write(&bad_ext, b"txt").unwrap();
        std::fs::write(&outside, b"ttf").unwrap();

        let collected = collect_font_files(
            &[
                good.to_string_lossy().to_string(),
                good.to_string_lossy().to_string(),
                bad_ext.to_string_lossy().to_string(),
                outside.to_string_lossy().to_string(),
            ],
            &fonts_dir,
        );
        assert_eq!(collected.len(), 1);
        assert_eq!(collected[0].name, "Custom.ttf");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validated_session_dir_rejects_traversal_and_empty_ids() {
        let root = std::path::Path::new("/tmp/projects");
        assert!(validated_session_dir(root, "").is_err());
        assert!(validated_session_dir(root, "../escape").is_err());
        assert!(validated_session_dir(root, "a/b").is_err());
        assert!(validated_session_dir(root, "session-1_abc").is_ok());
    }

    #[test]
    fn csp_allows_runtime_style_injection_for_ui_libraries() {
        let index_html = include_str!("../../index.html");
        assert!(
            !index_html.to_ascii_lowercase().contains("<style"),
            "index.html must not contain inline <style> tags (Tauri would nonce style-src and break NumberFlow/Sonner/Vaul)"
        );
        assert!(
            index_html.contains("/splash.css"),
            "index.html should load /splash.css"
        );

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let security = &config["app"]["security"];
        let csp = security["csp"].as_str().expect("app.security.csp must be a string");
        assert!(
            csp.contains("style-src 'self' 'unsafe-inline'"),
            "CSP must allow runtime style injection via style-src 'self' 'unsafe-inline'"
        );

        let disabled = security["dangerousDisableAssetCspModification"]
            .as_array()
            .expect("dangerousDisableAssetCspModification must be a list of directives");
        assert!(
            disabled.iter().any(|v| v.as_str() == Some("style-src")),
            "style-src CSP modification must be disabled so Tauri does not override 'unsafe-inline' with a nonce"
        );
        assert!(
            !disabled.iter().any(|v| v.as_str() == Some("script-src")),
            "script-src CSP modification must stay enabled"
        );
    }
}
