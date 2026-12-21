# Release Checklist — v0.1.0 (packaged end-to-end gate)

Run this against the **installed** application on a clean VM with no Python, Node,
Rust or system FFmpeg installed. The product targets **Windows 10 and Windows 11**
(64-bit), per `AGENTS.md` — so the gate is **two runs**:

1. a clean **Windows 11** VM, and
2. a clean **Windows 10 21H2 or later** VM.

Attach both completed checklists to the release PR/issue. Windows 10 is the lower
bound: the bundled FFmpeg 9.0.2 build requires Windows 10+ (UCRT64), Python 3.12
supports 8.1+, and WebView2 is installed by the NSIS bootstrapper when missing
(Windows 11 ships it). Windows 7/8.1 are **not** supported.

## 0. Artifact integrity

- [ ] Installer installs per-user without an administrator prompt.
- [ ] Signature state is as intended. **This project ships unsigned** (no
      Authenticode credential by decision — `docs/RELEASE_READINESS.md` BL-3), so
      record `signtool verify /pa /v "<installer>.exe"` reporting *no signature*
      and confirm the build is internal-only. If a credential is ever added,
      require a valid signature and timestamp here instead.
- [ ] Installer file name matches the tag (`Tafseer Clipper_0.1.0_x64-setup.exe`).
- [ ] App version shows `0.1.0` in Settings → Updates and `GET /health`.
- [ ] `THIRD_PARTY_NOTICES.md` is present in the install directory.
- [ ] The engine is the onedir resource: `backend\backend.exe` and
      `backend\_internal\` exist, and there is **no** `backend.exe` at the
      install root (an upgrade must have removed the 0.1.3 onefile).

## 1. Launch and shell plumbing

- [ ] App opens at 1280×800 (min 1024×700), branded icon in the taskbar/Start menu.
- [ ] Header sidecar pill turns **online** within ~30 s on first launch; tooltip shows version, GPU/CPU state and the accelerator name (hardware names only here, not in the main UI).
- [ ] `%LOCALAPPDATA%\Tafseer Clipper\logs\sidecar.log` exists and contains the startup paths.
- [ ] Closing the window leaves no `backend.exe` / `ffmpeg.exe` running (Task Manager).
- [ ] Re-opening the app starts a new sidecar on a free port (no 8008 collision if another process owns 8008).
- [ ] `%LOCALAPPDATA%\Tafseer Clipper\fonts` and `...\work` are created and writable.

## 1b. GPU acceleration pack (optional, NVIDIA)

- [ ] On a machine **without** an NVIDIA GPU: Settings → GPU acceleration shows "CPU only", no download button, and transcription/export still work (CPU fallback). No GPU product-line names or VRAM-capacity wording appear anywhere in the UI.
- [ ] On a machine **with** an NVIDIA GPU but no CUDA runtime: Settings and Step 1 show "GPU detected — runtime not installed" with an **Enable GPU acceleration** button; the download shows size/progress and a restart prompt.
- [ ] The pack lands in `%LOCALAPPDATA%\Tafseer Clipper\accel\<version>\` with `current.json`, and every file's SHA-256 matches the manifest.
- [ ] Corrupting one DLL then re-running the download fails with a readable error and leaves no half-installed runtime (sidecar still starts on CPU).
- [ ] After restart, `/health.acceleration.transcription` = `gpu` and transcription uses the GPU; unplugging/disabling the GPU or breaking the driver returns the app to CPU without blocking Step 1.
- [ ] Deleting `%LOCALAPPDATA%\Tafseer Clipper\accel` and restarting returns to CPU mode cleanly.

## 2. Step 1 — Ingest

- [ ] Drag-and-drop a real `.mp4` lecture returns an absolute path (native drop) and Step 1 accepts it.
- [ ] "Browse" opens the native Windows file dialog (no browser `<input type=file>` fallback).
- [ ] First local transcription downloads the Whisper model with visible progress/status and does not appear frozen.
- [ ] On a GPU-enabled machine: local `int8` transcription uses the GPU (`/health.acceleration.transcription` = `gpu`, `whisper.device` = `cuda`).
- [ ] On a machine **without** the GPU pack: transcription falls back to CPU with a visible "CPU (slower)" state instead of failing the step.
- [ ] Transcription completes; duration/segment count match the lecture; glossary replacements applied.
- [ ] Cancel during transcription leaves no orphan `ffmpeg.exe`; error is actionable.
- [ ] Settings → AI connection: **Test connection** reaches the configured provider and lists available models without spending tokens; a bad key shows the provider's error.
- [ ] Prompt preset selection/editing persists across restart.

## 3. Step 2 — Find Clips

- [ ] Discovery returns clips for a 1–3 h lecture, including proposals from the **first** part of the lecture (not just the tail).
- [ ] Approve / re-roll: approved intervals are excluded from the next run.
- [ ] Waveform renders without a multi-second freeze (precomputed peaks; 3 h WAV).
- [ ] Video player seeks, plays, and `J/K/L` shuttle changes the playback rate (rate readout visible); plain `←/→` move the playhead 1 s while `Shift`/`Alt` trim the in/out edges by the configured key step (0.2 s default).
- [ ] Cut buffer (+0.3 s) is applied to approved clips.

## 4. Step 3 — Subtitles

- [ ] 9:16 blur-fill preview shows the real video frame (blurred backdrop + contained foreground); center-crop mode differs.
- [ ] Imported `.ttf`/`.otf` font appears in the preview typography (FontFace), not a fallback system font.
- [ ] Thai auto-wrap respects Max Characters Per Line; long captions break instead of overflowing.
- [ ] `Ctrl+Enter` splits at the cursor into two cues with split text and timing (no duplicated text).
- [ ] Check Arabic (`POST /verify-arabic`) matches verses deterministically against the bundled offline Qur'an corpus and leaves non-Qur'anic lines unchanged for manual review (no AI call).
- [ ] Harakat padding, box opacity and per-line outline colour change **both** preview and burned output.
- [ ] Safe-zone guides show TikTok/Reels glyphs in 9:16 and hide in 16:9.

## 5. Step 4 — Export

- [ ] Queue rows show per-clip resolution + framing + sanitized filename; Windows reserved names (`CON`, `PRN`, …) are prefixed.
- [ ] Render with hardware encoding on a GPU machine: progress animates forward (NumberFlow), per-clip bars complete, counters never over/under-count.
- [ ] Force CPU fallback (disable the GPU / no NVENC available): the fallback is reported once and the batch completes on `libx264`.
- [ ] Output MP4 plays with burned-in dual-style subtitles, correct fonts, no clipped Harakat, correct aspect ratio.
- [ ] `.srt` sidecars are written when enabled; `.ass` job files are in the work dir.
- [ ] Filename template tokens (`{LectureName}`, `{Clip}`, `{Title}`, `{Resolution}`) match the queue preview exactly.
- [ ] Cancel mid-batch stops FFmpeg within a few seconds; no orphan `ffmpeg.exe`.
- [ ] Killing `backend.exe` mid-batch shows "Render interrupted" (not an infinite spinner), and the app can restart the sidecar.
- [ ] Switching wizard steps during a render keeps the batch running; returning to Step 4 shows live progress.

## 6. Persistence and resume

- [ ] Auto-save writes a session folder under `%LOCALAPPDATA%\com.muham.tafseer-clipper\projects\<session-id>\` (`session.tafseer`, `transcript.json`, `peaks.bin`). There is no folder picker in Settings.
- [ ] Restarting the app and resuming from Sessions restores step, clips and subtitles.
- [ ] Resuming after a sidecar restart does **not** require re-transcription (transcripts persisted in the session folder).
- [ ] Deleting a session moves its folder to `projects\trash\`; a 29-day-old folder is kept and a 31-day-old folder is purged on launch.
- [ ] Deleting `projects\index.json` and relaunching rebuilds the session list from the folders; deleting browser `localStorage` does not remove sessions.
- [ ] Replacing the lecture clears old subtitle tracks; Recent entries do not multiply.
- [ ] Settings (API keys, fonts, glossary, presets) survive restart; deleting all presets stays deleted after restart.

## 6b. Session bundles

- [ ] Ctrl + K → "Export session bundle (.zip)" writes a `.tafseer.zip` holding the session folder, its media and the fonts its styles use.
- [ ] Importing that bundle on a second machine creates a **new** session (the original is untouched) and opens it with its clips, subtitles and styles.
- [ ] The imported session's imported fonts are installed and registered, so the rendered subtitles use the same faces.
- [ ] The imported session's inserts resolve to their media, and the preview and the export both show them.
- [ ] A bundle without a transcript opens with the "transcript missing" notice instead of failing.
- [ ] Importing the same bundle twice creates two separate sessions.
- [ ] A `.tafseer` file from an older release still opens; a gate opened on its own opens with the "transcript missing" notice.
- [ ] A bundle whose file list does not match its manifest is refused with a readable message.

## 7. Updater

- [ ] Settings → Updates shows the current version and "Check for updates".
- [ ] With a newer `latest.json` published, the check offers the update, downloads it, installs and relaunches into the new version.
- [ ] Updater signature verification works (tampered artifact is rejected).
- [ ] In a browser dev build the Updates section explains that updates are only available in the installed app.

## 8. Uninstall / reinstall

- [ ] Uninstall from Windows Settings removes program files; user data (`%LOCALAPPDATA%\Tafseer Clipper` and `%LOCALAPPDATA%\com.muham.tafseer-clipper`) is preserved.
- [ ] Installing this build over the previous version leaves every `projects\<session-id>\` folder byte-identical (compare a checksum before and after).
- [ ] Reinstall finds existing fonts/sessions and works without reconfiguration.
- [ ] Uninstall leaves no running sidecar/ffmpeg processes and no firewall prompts.
- [ ] Copying `%LOCALAPPDATA%\com.muham.tafseer-clipper\projects\` to another machine (or restoring it from a backup) restores every session, transcript and waveform.

## 9. Diagnostics

- [ ] Settings → Engine & diagnostics → "Copy diagnostics" copies a readable bundle (versions, paths, health JSON, platform).
- [ ] A failed autosave surfaces the `lastAutosaveError` warning row.

## Sign-off

| Field | Value |
|---|---|
| Version / tag | |
| Installer SHA-256 | |
| Signature verified | |
| Clean VM OS build | |
| GPU / driver | |
| Tester / date | |
| Known issues | |
