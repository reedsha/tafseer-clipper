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

use std::io::{Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

/// The marker file at the root of every bundle.
pub const MANIFEST_NAME: &str = "bundle.json";

/// Files and folders of a session that travel in a bundle.
const SESSION_ENTRIES: &[&str] = &["session.tafseer", "transcript.json", "peaks.bin", "assets"];

/// The folder inside the bundle that carries the imported fonts.
pub const FONTS_DIR: &str = "fonts";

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
    if name.is_empty() || name.starts_with('/') || name.starts_with('\\') {
        return false;
    }
    // A Windows drive letter (`C:`) or a UNC path would escape the folder.
    if name.contains(':') {
        return false;
    }
    !Path::new(name)
        .components()
        .any(|component| matches!(component, Component::ParentDir))
}

/// Write a bundle.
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
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let file = std::fs::File::create(target).map_err(|error| error.to_string())?;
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

    writer.finish().map_err(|error| error.to_string())?;
    Ok(())
}

fn write_entry(
    writer: &mut ZipWriter<std::fs::File>,
    entry: &BundleFile,
    options: SimpleFileOptions,
) -> Result<(), String> {
    if !is_safe_archive_path(&entry.name) {
        return Err(format!("Unsafe bundle path: {}", entry.name));
    }
    let bytes = std::fs::read(&entry.source)
        .map_err(|error| format!("Could not read {}: {error}", entry.source.display()))?;
    writer
        .start_file(&entry.name, options)
        .map_err(|error| error.to_string())?;
    writer
        .write_all(&bytes)
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// A bundle that has been read but not yet written out.
pub struct ExtractedBundle {
    pub manifest: BundleManifest,
    /// The session's own files, by name inside the bundle.
    pub files: Vec<(String, Vec<u8>)>,
    /// The imported font files, by file name.
    pub fonts: Vec<(String, Vec<u8>)>,
}

/// Read a bundle and check its shape.
pub fn read_bundle(source: &Path) -> Result<ExtractedBundle, String> {
    let bytes =
        std::fs::read(source).map_err(|error| format!("Could not read the bundle: {error}"))?;
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|error| error.to_string())?;

    let mut manifest: BundleManifest = {
        let mut entry = archive
            .by_name(MANIFEST_NAME)
            .map_err(|_| "This is not a Tafseer Clipper session bundle.".to_string())?;
        let mut text = String::new();
        entry
            .read_to_string(&mut text)
            .map_err(|error| error.to_string())?;
        serde_json::from_str(&text).map_err(|error| error.to_string())?
    };

    let mut files = Vec::new();
    let mut fonts = Vec::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        let name = entry.name().map_err(|error| error.to_string())?.to_string();
        if !is_safe_archive_path(&name) {
            return Err(format!("Unsafe bundle path: {name}"));
        }
        if name == MANIFEST_NAME {
            continue;
        }
        let mut bytes = Vec::new();
        entry
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        if let Some(file_name) = name.strip_prefix(&format!("{FONTS_DIR}/")) {
            fonts.push((file_name.to_string(), bytes));
        } else {
            files.push((name, bytes));
        }
    }

    // The manifest's font list must match what the archive actually carries,
    // so a truncated bundle cannot claim a font it does not have.
    let mut actual: Vec<String> = fonts.iter().map(|(name, _)| name.clone()).collect();
    actual.sort();
    manifest.fonts.sort();
    if manifest.fonts != actual {
        return Err("The bundle's font list does not match its contents.".to_string());
    }

    Ok(ExtractedBundle {
        manifest,
        files,
        fonts,
    })
}

/// The session files a bundle is expected to carry.
pub fn session_entry_names() -> &'static [&'static str] {
    SESSION_ENTRIES
}

/// Write an extracted bundle into a session folder.
///
/// `session_dir` is the folder the session lives in; the files are written
/// inside it. A file the bundle does not carry is left alone, so a bundle
/// without a transcript does not delete an existing one.
pub fn write_into_session(bundle: &ExtractedBundle, session_dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(session_dir).map_err(|error| error.to_string())?;
    for (name, bytes) in &bundle.files {
        if !is_safe_archive_path(name) {
            return Err(format!("Unsafe bundle path: {name}"));
        }
        let target = session_dir.join(name);
        crate::session_store::atomic_write(&target, bytes, false)?;
    }
    Ok(())
}

/// Read a bundle's font files into a folder (the app's font directory).
pub fn write_fonts(bundle: &ExtractedBundle, fonts_dir: &Path) -> Result<Vec<String>, String> {
    std::fs::create_dir_all(fonts_dir).map_err(|error| error.to_string())?;
    let mut written = Vec::new();
    for (name, bytes) in &bundle.fonts {
        if !is_safe_archive_path(name) {
            return Err(format!("Unsafe font path: {name}"));
        }
        let target = fonts_dir.join(name);
        crate::session_store::atomic_write(&target, bytes, false)?;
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
        std::fs::write(&font, b"font bytes").unwrap();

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
        assert_eq!(bundle.fonts[0].1, b"font bytes");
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
}
