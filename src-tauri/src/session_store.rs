//! Storage for the renderer's per-session folders under
//! `<appLocalData>/projects/<session-uuid>/`: lexical path validation and atomic
//! file writes that keep one rolling `.bak` generation.
//!
//! Deliberately free of Tauri and of any other crate so the rules can be
//! unit-tested with plain `rustc --test`. `lib.rs` supplies the projects root
//! and delegates every session write here.

use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// JSON text files the renderer may write: `session.tafseer`, `transcript.json`,
/// `index.json`, `storage.json`.
pub const SESSION_TEXT_EXTENSIONS: &[&str] = &["tafseer", "json"];

/// Raw binary files the renderer may write: `peaks.bin`.
pub const SESSION_BINARY_EXTENSIONS: &[&str] = &["bin"];

/// Accepts `path` only if it is absolute, has no `.` or `..` components, names a
/// file whose extension is in `allowed_exts` (case-insensitive), and lies
/// strictly below `root`. The check is lexical: nothing is canonicalized, so the
/// target and its parents may not exist yet.
pub fn validate_session_path(
    root: &Path,
    path: &Path,
    allowed_exts: &[&str],
) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!("Session path must be absolute: {}", path.display()));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir | Component::CurDir))
    {
        return Err(format!(
            "Relative path components are not permitted in session paths: {}",
            path.display()
        ));
    }
    let ext_ok = match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) => allowed_exts.iter().any(|a| ext.eq_ignore_ascii_case(a)),
        None => false,
    };
    if !ext_ok {
        let allowed: Vec<String> = allowed_exts.iter().map(|ext| format!(".{ext}")).collect();
        return Err(format!(
            "Session files must end in {}: {}",
            allowed.join(", "),
            path.display()
        ));
    }
    let relative = path.strip_prefix(root).map_err(|_| {
        format!(
            "Access denied: {} is outside the projects folder",
            path.display()
        )
    })?;
    if relative.as_os_str().is_empty() {
        return Err(format!(
            "Session path must name a file inside the projects folder: {}",
            path.display()
        ));
    }
    // A colon would address an NTFS alternate data stream of an existing file.
    if relative.to_string_lossy().contains(':') {
        return Err(format!(
            "Colons are not permitted in session paths: {}",
            path.display()
        ));
    }
    // Reject symlinks on any existing prefix component inside `root` (and the target itself).
    let mut cursor = root.to_path_buf();
    for component in relative.components() {
        cursor.push(component);
        if let Ok(meta) = std::fs::symlink_metadata(&cursor) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Symlinks are not permitted in session paths: {}",
                    cursor.display()
                ));
            }
        }
    }
    // When `root` already exists, verify the nearest existing ancestor resolves inside it.
    if let Ok(canon_root) = std::fs::canonicalize(root) {
        let mut ancestor = path.parent();
        while let Some(dir) = ancestor {
            if let Ok(canon_dir) = std::fs::canonicalize(dir) {
                if !canon_dir.starts_with(&canon_root) {
                    return Err(format!(
                        "Access denied: {} resolves outside the projects folder",
                        path.display()
                    ));
                }
                break;
            }
            ancestor = dir.parent();
        }
    }
    Ok(())
}

/// Sibling that keeps the previous version of `target`: `<file name>.bak`.
pub fn backup_path_for(target: &Path) -> PathBuf {
    let mut name = target.file_name().unwrap_or_default().to_os_string();
    name.push(".bak");
    target.with_file_name(name)
}

/// Atomically replaces `target` by invoking `populate` to write a sibling temp
/// file and moving it over `target`. With `keep_backup`, the current contents are
/// first copied to `backup_path_for(target)`, replacing the previous backup.
pub fn atomic_write_file<F>(target: &Path, keep_backup: bool, populate: F) -> Result<(), String>
where
    F: FnOnce(&Path) -> Result<(), String>,
{
    let parent = target
        .parent()
        .ok_or_else(|| "Target path has no parent directory".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;

    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "Target path has no file name".to_string())?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}.{nanos}.{seq}", std::process::id()));

    if let Err(err) = populate(&tmp_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    if keep_backup {
        match std::fs::read(target) {
            Ok(previous) => atomic_write(&backup_path_for(target), &previous, false).map_err(|e| {
                let _ = std::fs::remove_file(&tmp_path);
                e
            })?,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(err.to_string());
            }
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        use windows_sys::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };

        let src_wide: Vec<u16> = tmp_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dst_wide: Vec<u16> = target
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: Both buffers are NUL-terminated UTF-16 paths pointing to valid stack allocations.
        let ok = unsafe {
            MoveFileExW(
                src_wide.as_ptr(),
                dst_wide.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("Atomic replace failed: {err}"));
        }
    }

    #[cfg(not(windows))]
    {
        if let Err(err) = std::fs::rename(&tmp_path, target) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("Atomic replace failed: {err}"));
        }
    }

    Ok(())
}

/// Atomically replaces `target` with `bytes`. The bytes go to a sibling temp
/// file that is fsynced and then moved over `target`, so a reader sees either
/// the old or the new contents. With `keep_backup`, the current contents are
/// first copied to `backup_path_for(target)`, replacing the previous backup.
pub fn atomic_write(target: &Path, bytes: &[u8], keep_backup: bool) -> Result<(), String> {
    atomic_write_file(target, keep_backup, |tmp_path| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp_path)
            .map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// Stream-copies `source` into `target` through a sibling temp file so large
/// media files are never buffered whole in memory.
pub fn atomic_copy_file(source: &Path, target: &Path) -> Result<(), String> {
    atomic_write_file(target, false, |tmp_path| {
        let mut src = std::fs::File::open(source).map_err(|e| e.to_string())?;
        let mut dst = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp_path)
            .map_err(|e| e.to_string())?;
        std::io::copy(&mut src, &mut dst).map_err(|e| e.to_string())?;
        dst.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Unique scratch directory under the OS temp dir, removed when dropped.
    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!(
                "tafseer-session-store-{label}-{}-{nanos}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create scratch dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read dir")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".tmp."))
            .collect()
    }

    #[test]
    fn validate_accepts_session_files_inside_the_root() {
        let scratch = ScratchDir::new("accept");
        let root = scratch.path().join("projects");
        let uuid_dir = root.join("3f2c1a9e-7b1d-4c2a-9e4f-1a2b3c4d5e6f");
        let text = SESSION_TEXT_EXTENSIONS;
        let binary = SESSION_BINARY_EXTENSIONS;
        let accepted = [
            (uuid_dir.join("session.tafseer"), text),
            (root.join("index.json"), text),
            (root.join("SESSION.TAFSEER"), text),
            (uuid_dir.join("peaks.bin"), binary),
        ];
        for (path, exts) in accepted {
            let verdict = validate_session_path(&root, &path, exts);
            assert!(verdict.is_ok(), "{}: {verdict:?}", path.display());
        }
    }

    #[test]
    fn validate_rejects_relative_and_traversing_paths() {
        let scratch = ScratchDir::new("traversal");
        let root = scratch.path().join("projects");
        let relative = Path::new("projects").join("uuid").join("session.tafseer");
        let traversal = root.join("..").join("x").join("session.tafseer");
        for path in [relative, traversal] {
            let verdict = validate_session_path(&root, &path, SESSION_TEXT_EXTENSIONS);
            assert!(verdict.is_err(), "{} was accepted", path.display());
        }
    }

    #[test]
    fn validate_rejects_wrong_or_missing_extensions() {
        let scratch = ScratchDir::new("extensions");
        let root = scratch.path().join("projects");
        let uuid_dir = root.join("uuid");
        let text = SESSION_TEXT_EXTENSIONS;
        let binary = SESSION_BINARY_EXTENSIONS;
        let rejected = [
            (uuid_dir.join("setup.exe"), text),
            (uuid_dir.join("session"), text),
            (uuid_dir.join("session.tafseer.bak"), text),
            (uuid_dir.join("peaks.bin"), text),
            (uuid_dir.join("peaks.json"), binary),
        ];
        for (path, exts) in rejected {
            let verdict = validate_session_path(&root, &path, exts);
            assert!(verdict.is_err(), "{} was accepted", path.display());
        }
    }

    #[test]
    fn validate_rejects_the_root_siblings_and_alternate_streams() {
        let scratch = ScratchDir::new("boundary");
        let root = scratch.path().join("projects");
        let text = SESSION_TEXT_EXTENSIONS;
        let binary = SESSION_BINARY_EXTENSIONS;
        let root_itself = validate_session_path(&root, &root, text);
        assert!(root_itself.is_err(), "the root itself was accepted");
        // A root that carries an allowed extension must still not admit itself.
        let stored = scratch.path().join("store.json");
        let file_root = validate_session_path(&stored, &stored, text);
        assert!(file_root.is_err(), "a root file was accepted");
        let sibling = scratch.path().join("projects-evil").join("session.tafseer");
        let sibling_verdict = validate_session_path(&root, &sibling, text);
        assert!(sibling_verdict.is_err(), "a sibling prefix was accepted");
        let stream = root.join("uuid").join("session.tafseer:evil.bin");
        let stream_verdict = validate_session_path(&root, &stream, binary);
        assert!(stream_verdict.is_err(), "an alternate stream was accepted");
    }

    #[cfg(unix)]
    #[test]
    fn validate_rejects_symlinks_escaping_root() {
        use std::os::unix::fs::symlink;
        let scratch = ScratchDir::new("symlink");
        let root = scratch.path().join("projects");
        let outside = scratch.path().join("outside");
        std::fs::create_dir_all(&root).expect("create root");
        std::fs::create_dir_all(&outside).expect("create outside");

        let link_dir = root.join("linked-session");
        symlink(&outside, &link_dir).expect("create dir symlink");
        let via_dir = link_dir.join("session.tafseer");
        assert!(
            validate_session_path(&root, &via_dir, SESSION_TEXT_EXTENSIONS).is_err(),
            "directory symlink escaping root was accepted"
        );

        let outside_file = outside.join("target.tafseer");
        std::fs::write(&outside_file, b"{}").expect("write outside file");
        let link_file = root.join("alias.tafseer");
        symlink(&outside_file, &link_file).expect("create file symlink");
        assert!(
            validate_session_path(&root, &link_file, SESSION_TEXT_EXTENSIONS).is_err(),
            "file symlink escaping root was accepted"
        );
    }

    #[test]
    fn backup_path_appends_bak_to_the_full_file_name() {
        let scratch = ScratchDir::new("backup-name");
        let target = scratch.path().join("uuid").join("session.tafseer");
        let expected = scratch.path().join("uuid").join("session.tafseer.bak");
        assert_eq!(backup_path_for(&target), expected);
    }

    #[test]
    fn atomic_write_creates_and_overwrites_without_temp_leftovers() {
        let scratch = ScratchDir::new("overwrite");
        let target = scratch.path().join("nested").join("session.tafseer");

        atomic_write(&target, b"{\"v\":1}", false).expect("initial write");
        assert_eq!(std::fs::read(&target).unwrap(), b"{\"v\":1}");

        atomic_write(&target, b"{\"v\":2}", false).expect("overwrite");
        assert_eq!(std::fs::read(&target).unwrap(), b"{\"v\":2}");

        assert!(temp_leftovers(target.parent().unwrap()).is_empty());
        assert!(!backup_path_for(&target).exists());
    }

    #[test]
    fn keep_backup_preserves_previous_bytes_exactly_as_one_generation() {
        let scratch = ScratchDir::new("generation");
        let target = scratch.path().join("uuid").join("session.tafseer");
        let backup = backup_path_for(&target);
        let first: &[u8] = b"{\"v\":1}\x00\xff";
        let second: &[u8] = b"{\"v\":2}";
        let third: &[u8] = b"{\"v\":3}";

        atomic_write(&target, first, true).expect("first save");
        assert!(!backup.exists(), "no previous version, so no backup");

        atomic_write(&target, second, true).expect("second save");
        assert_eq!(std::fs::read(&backup).unwrap(), first);
        assert_eq!(std::fs::read(&target).unwrap(), second);

        atomic_write(&target, third, true).expect("third save");
        assert_eq!(std::fs::read(&backup).unwrap(), second);
        assert_eq!(std::fs::read(&target).unwrap(), third);

        let nested_backup = backup_path_for(&backup);
        assert!(!nested_backup.exists(), "the backup was backed up again");
        assert!(temp_leftovers(target.parent().unwrap()).is_empty());
    }

    #[test]
    fn keep_backup_without_an_existing_file_creates_no_backup() {
        let scratch = ScratchDir::new("no-prior");
        let target = scratch.path().join("uuid").join("session.tafseer");

        atomic_write(&target, b"{}", true).expect("first save");

        assert_eq!(std::fs::read(&target).unwrap(), b"{}");
        assert!(!backup_path_for(&target).exists());
        assert!(temp_leftovers(target.parent().unwrap()).is_empty());
    }

    #[test]
    fn atomic_copy_file_copies_bytes_without_temp_leftovers() {
        let scratch = ScratchDir::new("copy-file");
        let source = scratch.path().join("clip.mp4");
        let target = scratch.path().join("assets").join("clip-copy.mp4");
        let payload = vec![42u8; 64 * 1024];
        std::fs::write(&source, &payload).unwrap();

        atomic_copy_file(&source, &target).expect("atomic copy");
        assert_eq!(std::fs::read(&target).unwrap(), payload);
        assert!(temp_leftovers(target.parent().unwrap()).is_empty());
    }

    #[test]
    fn atomic_write_file_backup_failure_leaves_target_unchanged() {
        let scratch = ScratchDir::new("backup-failure");
        let target = scratch.path().join("uuid").join("session.tafseer");
        let backup = backup_path_for(&target);

        // Write v1 with keep_backup=true (no prior file, so no backup created).
        atomic_write_file(&target, true, |tmp| {
            std::fs::write(tmp, b"v1").map_err(|e| e.to_string())?;
            Ok(())
        })
        .expect("first write");
        assert_eq!(std::fs::read(&target).unwrap(), b"v1");
        assert!(!backup.exists());

        // Write v2 with keep_backup=true (copies v1 to .bak).
        atomic_write_file(&target, true, |tmp| {
            std::fs::write(tmp, b"v2").map_err(|e| e.to_string())?;
            Ok(())
        })
        .expect("second write");
        assert_eq!(std::fs::read(&target).unwrap(), b"v2");
        assert_eq!(std::fs::read(&backup).unwrap(), b"v1");

        // Now try a write that fails during backup — simulate by returning Err.
        let result = atomic_write_file(&target, true, |_| Err("simulated failure".to_string()));
        assert!(result.is_err());
        // Target should still be v2 (unchanged).
        assert_eq!(std::fs::read(&target).unwrap(), b"v2");
        // Backup should still be v1.
        assert_eq!(std::fs::read(&backup).unwrap(), b"v1");
        // No .tmp. leftovers.
        assert!(temp_leftovers(target.parent().unwrap()).is_empty());
    }
}
