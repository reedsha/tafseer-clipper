//! Session bundles: a `.tafseer.zip` that carries one session folder to
//! another machine.
//!
//! The bundle holds the session's own files (the gate, the transcript, the
//! waveform envelope and the session's media) plus the imported font files the
//! session's styles reference. Fonts matter: without them the other machine
//! renders the same subtitles in a different face.
//!
//! Deliberately free of Tauri so the layout rules can be unit-tested with
//! plain `rustc --test`.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

/// The marker file at the root of every bundle.
pub const MANIFEST_NAME: &str = "bundle.json";

/// Files and folders of a session that travel in a bundle.
const SESSION_ENTRIES: &[&str] = &["session.tafseer", "transcript.json", "peaks.bin", "assets"];

/// The folder inside the bundle that carries the imported fonts.
pub const FONTS_DIR: &str = "fonts";

/// Font file extensions a bundle may install.
pub const ALLOWED_FONT_EXTENSIONS: &[&str] = &["ttf", "otf"];

/// Media extensions the app may own inside a session's `assets/` folder.
pub const INSERT_ASSET_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "mp4", "mov", "mkv", "webm", "avi", "m4v",
];

const MAX_BUNDLE_ENTRIES: usize = 512;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_FONT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_BUNDLE_UNCOMPRESSED_BYTES: u64 = 2 * 1024 * 1024 * 1024;

static STAGING_COUNTER: AtomicU64 = AtomicU64::new(0);

const WINDOWS_RESERVED_STEMS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

fn is_windows_reserved_name(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or(segment);
    WINDOWS_RESERVED_STEMS
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(stem))
}

fn has_valid_font_magic(path: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 4];
    if file.read_exact(&mut magic).is_err() {
        return false;
    }
    matches!(
        &magic,
        b"\x00\x01\x00\x00" | b"OTTO" | b"true" | b"ttcf"
    )
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buf).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    Ok(out)
}

/// What a bundle says about itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleManifest {
    /// The app that wrote the bundle.
    pub app: String,
    /// The schema of the gate inside the bundle.
    pub schema_version: u32,
    /// The session id inside the bundle.
    pub session_id: String,
    /// The session's display name.
    pub name: String,
    /// The font files that travel with the session, by name.
    pub fonts: Vec<String>,
}

/// A file inside a bundle: where it comes from and where it lands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleFile {
    /// The path on disk.
    pub source: PathBuf,
    /// The path inside the bundle, with `/` separators.
    pub name: String,
}

/// Reject a name that would escape the bundle when it is extracted.
fn is_safe_archive_path(name: &str) -> bool {
    if name.is_empty()
        || name.starts_with('/')
        || name.starts_with('\\')
        || name.contains('\\')
        || name.chars().any(|ch| ch.is_control())
    {
        return false;
    }
    // A Windows drive letter (`C:`) or an NTFS stream would escape the folder.
    if name.contains(':') {
        return false;
    }
    for segment in name.split('/') {
        if segment.is_empty()
            || segment.ends_with('.')
            || segment.ends_with(' ')
            || is_windows_reserved_name(segment)
        {
            return false;
        }
    }
    !Path::new(name).components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::CurDir | Component::RootDir | Component::Prefix(_)
        )
    })
}

fn has_allowed_extension(name: &str, allowed: &[&str]) -> bool {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| allowed.iter().any(|candidate| ext.eq_ignore_ascii_case(candidate)))
}

fn is_allowed_session_entry(name: &str) -> bool {
    if SESSION_ENTRIES
        .iter()
        .any(|entry| *entry != "assets" && *entry == name)
    {
        return true;
    }
    if let Some(asset) = name.strip_prefix("assets/") {
        return !asset.is_empty()
            && !asset.contains('/')
            && has_allowed_extension(asset, INSERT_ASSET_EXTENSIONS);
    }
    false
}

fn is_allowed_font_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && is_safe_archive_path(name)
        && has_allowed_extension(name, ALLOWED_FONT_EXTENSIONS)
}

/// Write a bundle atomically using a sibling temporary file.
///
/// `files` are the session's own files; `fonts` are the imported font files
/// the session's styles reference. Everything is written under one root so a
/// bundle always has the same shape.
pub fn write_bundle(
    target: &Path,
    manifest: &BundleManifest,
    files: &[BundleFile],
    fonts: &[BundleFile],
) -> Result<(), String> {
    crate::session_store::atomic_write_file(target, false, |tmp_path| {
        let file = std::fs::File::create(tmp_path).map_err(|error| error.to_string())?;
        let mut writer = ZipWriter::new(file);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(0o644);

        let manifest_json =
            serde_json::to_string_pretty(manifest).map_err(|error| error.to_string())?;
        writer
            .start_file(MANIFEST_NAME, options)
            .map_err(|error| error.to_string())?;
        writer
            .write_all(manifest_json.as_bytes())
            .map_err(|error| error.to_string())?;

        for entry in files {
            write_entry(&mut writer, entry, options)?;
        }
        for font in fonts {
            let name = format!("{FONTS_DIR}/{}", font.name);
            let entry = BundleFile {
                source: font.source.clone(),
                name,
            };
            write_entry(&mut writer, &entry, options)?;
        }

        let finished = writer.finish().map_err(|error| error.to_string())?;
        finished.sync_all().map_err(|error| error.to_string())?;
        Ok(())
    })
}

fn write_entry(
    writer: &mut ZipWriter<std::fs::File>,
    entry: &BundleFile,
    options: SimpleFileOptions,
) -> Result<(), String> {
    if !is_safe_archive_path(&entry.name) {
        return Err(format!("Unsafe bundle path: {}", entry.name));
    }
    let mut source = std::fs::File::open(&entry.source)
        .map_err(|error| format!("Could not read {}: {error}", entry.source.display()))?;
    writer
        .start_file(&entry.name, options)
        .map_err(|error| error.to_string())?;
    std::io::copy(&mut source, writer).map_err(|error| error.to_string())?;
    Ok(())
}

struct StagingGuard(PathBuf);

impl Drop for StagingGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A bundle that has been streamed into a temporary staging directory.
pub struct ExtractedBundle {
    pub manifest: BundleManifest,
    /// Temporary directory holding extracted entries; removed automatically on drop.
    staging_dir: PathBuf,
    /// The session's own files, by name inside the bundle and staged path.
    pub files: Vec<(String, PathBuf)>,
    /// The imported font files, by file name and staged path.
    pub fonts: Vec<(String, PathBuf)>,
}

impl Drop for ExtractedBundle {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.staging_dir);
    }
}

fn create_staging_dir() -> Result<PathBuf, String> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = STAGING_COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "tafseer-bundle-stage-{}-{nanos}-{seq}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

fn stream_entry_to_file<R: Read>(
    reader: &mut R,
    dest: &Path,
    max_bytes: u64,
    too_large_msg: &str,
) -> Result<u64, String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut out = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .map_err(|error| error.to_string())?;
    let mut buf = [0u8; 64 * 1024];
    let mut written: u64 = 0;
    loop {
        let read = reader.read(&mut buf).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        written = written.saturating_add(read as u64);
        if written > max_bytes {
            return Err(too_large_msg.to_string());
        }
        out.write_all(&buf[..read])
            .map_err(|error| error.to_string())?;
    }
    out.flush().map_err(|error| error.to_string())?;
    Ok(written)
}

/// Read a bundle and check its shape, streaming entries to a temp staging directory.
pub fn read_bundle(source: &Path) -> Result<ExtractedBundle, String> {
    let file =
        std::fs::File::open(source).map_err(|error| format!("Could not read the bundle: {error}"))?;
    let mut archive = ZipArchive::new(file).map_err(|error| error.to_string())?;
    if archive.len() > MAX_BUNDLE_ENTRIES {
        return Err("This session bundle contains too many files.".to_string());
    }

    let mut manifest: BundleManifest = {
        let entry = archive
            .by_name(MANIFEST_NAME)
            .map_err(|_| "This is not a Tafseer Clipper session bundle.".to_string())?;
        let mut text = String::new();
        entry
            .take(MAX_MANIFEST_BYTES + 1)
            .read_to_string(&mut text)
            .map_err(|error| error.to_string())?;
        if text.len() as u64 > MAX_MANIFEST_BYTES {
            return Err("The bundle manifest is too large.".to_string());
        }
        serde_json::from_str(&text).map_err(|error| error.to_string())?
    };

    if manifest.app != "Tafseer Clipper" {
        return Err("This bundle was not created by Tafseer Clipper.".to_string());
    }
    if manifest.schema_version < 1 || manifest.schema_version > 2 {
        return Err(format!(
            "Unsupported bundle schema version: {}.",
            manifest.schema_version
        ));
    }

    let staging_dir = create_staging_dir()?;
    let staging_guard = StagingGuard(staging_dir.clone());

    let mut files = Vec::new();
    let mut fonts = Vec::new();
    let mut seen_entries = HashSet::new();
    let mut total_bytes: u64 = 0;

    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().map_err(|error| error.to_string())?.to_string();
        if !is_safe_archive_path(&name) {
            return Err(format!("Unsafe bundle path: {name}"));
        }
        if !seen_entries.insert(name.to_ascii_lowercase()) {
            return Err(format!("Duplicate bundle entry: {name}"));
        }
        if name == MANIFEST_NAME {
            continue;
        }

        let font_name = name.strip_prefix(&format!("{FONTS_DIR}/"));
        if let Some(file_name) = font_name {
            if !is_allowed_font_name(file_name) {
                return Err(format!("Unsupported font entry in bundle: {name}"));
            }
        } else if !is_allowed_session_entry(&name) {
            return Err(format!("Unexpected entry in bundle: {name}"));
        }

        let remaining = MAX_BUNDLE_UNCOMPRESSED_BYTES.saturating_sub(total_bytes);
        let limit = if font_name.is_some() {
            remaining.min(MAX_FONT_BYTES)
        } else {
            remaining
        };
        let staged_path = staging_dir.join(&name);
        let too_large = if font_name.is_some() && limit == MAX_FONT_BYTES {
            "A font file inside this bundle exceeds the 32 MB limit."
        } else {
            "This session bundle exceeds the maximum allowed size."
        };
        let written = stream_entry_to_file(&mut entry, &staged_path, limit, too_large)?;
        total_bytes = total_bytes.saturating_add(written);

        if let Some(file_name) = font_name {
            if !has_valid_font_magic(&staged_path) {
                return Err(format!("Font entry is not a valid TTF/OTF file: {name}"));
            }
            fonts.push((file_name.to_string(), staged_path));
        } else {
            files.push((name, staged_path));
        }
    }

    if !files.iter().any(|(name, _)| name == "session.tafseer") {
        return Err("The bundle is missing its session file (session.tafseer).".to_string());
    }

    // The manifest's font list must match what the archive actually carries,
    // so a truncated bundle cannot claim a font it does not have.
    let mut actual: Vec<String> = fonts.iter().map(|(name, _)| name.clone()).collect();
    actual.sort();
    manifest.fonts.sort();
    if manifest.fonts != actual {
        return Err("The bundle's font list does not match its contents.".to_string());
    }

    // Ownership moves into ExtractedBundle, which cleans up on drop.
    let owned_dir = staging_guard.0.clone();
    std::mem::forget(staging_guard);

    Ok(ExtractedBundle {
        manifest,
        staging_dir: owned_dir,
        files,
        fonts,
    })
}

/// Replace the session id inside the bundle's `session.tafseer` gate and manifest
/// so importing creates an independent session without overwriting the source.
pub fn rewrite_gate_session_id(
    bundle: &mut ExtractedBundle,
    new_session_id: &str,
) -> Result<(), String> {
    let (_, gate_path) = bundle
        .files
        .iter()
        .find(|(name, _)| name == "session.tafseer")
        .ok_or_else(|| "The bundle is missing its session file (session.tafseer).".to_string())?;
    let bytes = std::fs::read(gate_path).map_err(|error| error.to_string())?;
    let mut value: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid session file in bundle: {error}"))?;
    let project = value
        .get_mut("project")
        .and_then(|item| item.as_object_mut())
        .ok_or_else(|| "Bundle session file has no project object.".to_string())?;
    project.insert(
        "id".to_string(),
        serde_json::Value::String(new_session_id.to_string()),
    );
    let updated = serde_json::to_vec(&value).map_err(|error| error.to_string())?;
    crate::session_store::atomic_write(gate_path, &updated, false)?;
    bundle.manifest.session_id = new_session_id.to_string();
    Ok(())
}

/// Write an extracted bundle into a session folder.
///
/// `session_dir` is the folder the session lives in; the files are copied
/// inside it. A file the bundle does not carry is left alone, so a bundle
/// without a transcript does not delete an existing one.
pub fn write_into_session(bundle: &ExtractedBundle, session_dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(session_dir).map_err(|error| error.to_string())?;
    for (name, staged_path) in &bundle.files {
        if !is_safe_archive_path(name) {
            return Err(format!("Unsafe bundle path: {name}"));
        }
        let target = session_dir.join(name);
        crate::session_store::atomic_copy_file(staged_path, &target)?;
    }
    Ok(())
}

/// Copy a bundle's font files into a folder (the app's font directory) without
/// clobbering an existing file that carries different bytes.
pub fn write_fonts(bundle: &ExtractedBundle, fonts_dir: &Path) -> Result<Vec<String>, String> {
    std::fs::create_dir_all(fonts_dir).map_err(|error| error.to_string())?;
    let mut written = Vec::new();
    for (name, staged_path) in &bundle.fonts {
        if !is_safe_archive_path(name) {
            return Err(format!("Unsafe font path: {name}"));
        }
        let candidate = fonts_dir.join(name);
        if candidate.is_file() {
            let src_hash = sha256_file_hex(staged_path)?;
            let dst_hash = sha256_file_hex(&candidate)?;
            if src_hash == dst_hash {
                written.push(name.clone());
                continue;
            }
            let stem = Path::new(name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("font");
            let ext = Path::new(name)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("ttf");
            let alt_name = format!("{stem}-{}.{ext}", &src_hash[..8]);
            let alt_target = fonts_dir.join(&alt_name);
            crate::session_store::atomic_copy_file(staged_path, &alt_target)?;
            written.push(alt_name);
            continue;
        }
        crate::session_store::atomic_copy_file(staged_path, &candidate)?;
        written.push(name.clone());
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!(
                "tafseer-bundle-{label}-{}-{nanos}",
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

    fn manifest() -> BundleManifest {
        BundleManifest {
            app: "Tafseer Clipper".to_string(),
            schema_version: 2,
            session_id: "session-1".to_string(),
            name: "Lecture".to_string(),
            fonts: vec!["Custom.ttf".to_string()],
        }
    }

    #[test]
    fn a_bundle_round_trips_its_session_files_and_fonts() {
        let scratch = ScratchDir::new("round-trip");
        let gate = scratch.path().join("session.tafseer");
        let font = scratch.path().join("Custom.ttf");
        std::fs::write(&gate, b"{\"format\":\"tafseer-project\"}").unwrap();
        std::fs::write(&font, b"\x00\x01\x00\x00font bytes").unwrap();

        let bundle_path = scratch.path().join("out.tafseer.zip");
        write_bundle(
            &bundle_path,
            &manifest(),
            &[BundleFile {
                source: gate,
                name: "session.tafseer".to_string(),
            }],
            &[BundleFile {
                source: font,
                name: "Custom.ttf".to_string(),
            }],
        )
        .expect("write bundle");

        let bundle = read_bundle(&bundle_path).expect("read bundle");
        assert_eq!(bundle.manifest.session_id, "session-1");
        assert_eq!(bundle.manifest.fonts, vec!["Custom.ttf".to_string()]);
        assert_eq!(bundle.files.len(), 1);
        assert_eq!(bundle.files[0].0, "session.tafseer");
        assert_eq!(bundle.fonts.len(), 1);
        assert_eq!(
            std::fs::read(&bundle.fonts[0].1).unwrap(),
            b"\x00\x01\x00\x00font bytes"
        );
    }

    #[test]
    fn a_bundle_without_a_transcript_is_still_valid() {
        let scratch = ScratchDir::new("no-transcript");
        let gate = scratch.path().join("session.tafseer");
        std::fs::write(&gate, b"{}").unwrap();
        let bundle_path = scratch.path().join("out.tafseer.zip");
        let mut m = manifest();
        m.fonts.clear();
        write_bundle(
            &bundle_path,
            &m,
            &[BundleFile {
                source: gate,
                name: "session.tafseer".to_string(),
            }],
            &[],
        )
        .expect("write bundle");

        let bundle = read_bundle(&bundle_path).expect("read bundle");
        assert!(bundle.fonts.is_empty());
        assert!(bundle
            .files
            .iter()
            .all(|(name, _)| name == "session.tafseer"));
    }

    #[test]
    fn a_file_that_is_not_a_bundle_is_rejected() {
        let scratch = ScratchDir::new("not-a-bundle");
        let path = scratch.path().join("random.zip");
        std::fs::write(&path, b"not a zip at all").unwrap();
        assert!(read_bundle(&path).is_err());
    }

    #[test]
    fn a_manifest_that_lies_about_its_fonts_is_rejected() {
        let scratch = ScratchDir::new("lying-manifest");
        let gate = scratch.path().join("session.tafseer");
        std::fs::write(&gate, b"{}").unwrap();
        let bundle_path = scratch.path().join("out.tafseer.zip");
        // The manifest claims a font the archive does not carry.
        write_bundle(
            &bundle_path,
            &manifest(),
            &[BundleFile {
                source: gate,
                name: "session.tafseer".to_string(),
            }],
            &[],
        )
        .expect("write bundle");
        assert!(read_bundle(&bundle_path).is_err());
    }

    #[test]
    fn unsafe_paths_are_refused() {
        assert!(!is_safe_archive_path("../escape"));
        assert!(!is_safe_archive_path("./dot"));
        assert!(!is_safe_archive_path("assets\\..\\escape"));
        assert!(!is_safe_archive_path("/absolute"));
        assert!(!is_safe_archive_path("C:/windows"));
        assert!(!is_safe_archive_path(""));
        assert!(is_safe_archive_path("session.tafseer"));
        assert!(is_safe_archive_path("fonts/Custom.ttf"));
        assert!(is_safe_archive_path("assets/clip.png"));
    }

    #[test]
    fn writing_into_a_session_leaves_unrelated_files_alone() {
        let scratch = ScratchDir::new("write-into");
        let gate = scratch.path().join("session.tafseer");
        std::fs::write(&gate, b"{}").unwrap();
        let bundle_path = scratch.path().join("out.tafseer.zip");
        let mut m = manifest();
        m.fonts.clear();
        write_bundle(
            &bundle_path,
            &m,
            &[BundleFile {
                source: gate,
                name: "session.tafseer".to_string(),
            }],
            &[],
        )
        .expect("write bundle");

        let session_dir = scratch.path().join("session");
        std::fs::create_dir_all(&session_dir).unwrap();
        std::fs::write(session_dir.join("transcript.json"), b"keep me").unwrap();

        let bundle = read_bundle(&bundle_path).expect("read bundle");
        write_into_session(&bundle, &session_dir).expect("write into session");
        assert_eq!(
            std::fs::read(session_dir.join("transcript.json")).unwrap(),
            b"keep me"
        );
        assert!(session_dir.join("session.tafseer").exists());
    }

    #[test]
    fn rewrite_gate_session_id_updates_gate_and_manifest() {
        let scratch = ScratchDir::new("rewrite-id");
        let gate = scratch.path().join("session.tafseer");
        std::fs::write(
            &gate,
            br#"{"format":"tafseer-project","schemaVersion":2,"project":{"id":"old-id","name":"Lecture"}}"#,
        )
        .unwrap();
        let bundle_path = scratch.path().join("out.tafseer.zip");
        let mut m = manifest();
        m.fonts.clear();
        write_bundle(
            &bundle_path,
            &m,
            &[BundleFile {
                source: gate,
                name: "session.tafseer".to_string(),
            }],
            &[],
        )
        .expect("write bundle");

        let mut bundle = read_bundle(&bundle_path).expect("read bundle");
        rewrite_gate_session_id(&mut bundle, "new-id").expect("rewrite id");
        assert_eq!(bundle.manifest.session_id, "new-id");
        let gate_bytes = std::fs::read(&bundle.files[0].1).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&gate_bytes).unwrap();
        assert_eq!(parsed["project"]["id"], "new-id");
    }

    #[test]
    fn read_bundle_skips_directories_and_rejects_disallowed_or_missing_gate_entries() {
        let scratch = ScratchDir::new("strict-entries");
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let valid_manifest = serde_json::to_string(&BundleManifest {
            app: "Tafseer Clipper".to_string(),
            schema_version: 2,
            session_id: "s1".to_string(),
            name: "Lecture".to_string(),
            fonts: vec![],
        })
        .unwrap();

        // 1. Directory entries alongside valid files are skipped cleanly.
        let with_dirs = scratch.path().join("with-dirs.tafseer.zip");
        {
            let mut writer = ZipWriter::new(std::fs::File::create(&with_dirs).unwrap());
            writer.add_directory("assets/", options).unwrap();
            writer.start_file(MANIFEST_NAME, options).unwrap();
            writer.write_all(valid_manifest.as_bytes()).unwrap();
            writer.start_file("session.tafseer", options).unwrap();
            writer.write_all(b"{}").unwrap();
            writer.start_file("assets/slide.png", options).unwrap();
            writer.write_all(b"png").unwrap();
            writer.finish().unwrap();
        }
        let parsed = read_bundle(&with_dirs).expect("bundle with dir entry succeeds");
        assert_eq!(parsed.files.len(), 2);

        // 2. Missing session.tafseer is rejected.
        let no_gate = scratch.path().join("no-gate.tafseer.zip");
        {
            let mut writer = ZipWriter::new(std::fs::File::create(&no_gate).unwrap());
            writer.start_file(MANIFEST_NAME, options).unwrap();
            writer.write_all(valid_manifest.as_bytes()).unwrap();
            writer.start_file("transcript.json", options).unwrap();
            writer.write_all(b"{}").unwrap();
            writer.finish().unwrap();
        }
        assert!(read_bundle(&no_gate).is_err());

        // 3. Disallowed session entry or non-font under fonts/ is rejected.
        let evil_entry = scratch.path().join("evil.tafseer.zip");
        {
            let mut writer = ZipWriter::new(std::fs::File::create(&evil_entry).unwrap());
            writer.start_file(MANIFEST_NAME, options).unwrap();
            writer.write_all(valid_manifest.as_bytes()).unwrap();
            writer.start_file("session.tafseer", options).unwrap();
            writer.write_all(b"{}").unwrap();
            writer.start_file("payload.exe", options).unwrap();
            writer.write_all(b"MZ").unwrap();
            writer.finish().unwrap();
        }
        assert!(read_bundle(&evil_entry).is_err());

        let nested_font = scratch.path().join("nested-font.tafseer.zip");
        {
            let mut writer = ZipWriter::new(std::fs::File::create(&nested_font).unwrap());
            writer.start_file(MANIFEST_NAME, options).unwrap();
            writer.write_all(valid_manifest.as_bytes()).unwrap();
            writer.start_file("session.tafseer", options).unwrap();
            writer.write_all(b"{}").unwrap();
            writer.start_file("fonts/sub/Custom.ttf", options).unwrap();
            writer.write_all(b"ttf").unwrap();
            writer.finish().unwrap();
        }
        assert!(read_bundle(&nested_font).is_err());
    }
}
