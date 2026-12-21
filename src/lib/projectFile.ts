/**
 * `.tafseer` project file support: serialization, validation, disk I/O and the
 * localStorage auto-save journal that powers "Recent Lectures / Resume".
 *
 * Disk I/O prefers the File System Access API (available in Chromium/WebView2)
 * and falls back to an anchor download / file-input picker elsewhere.
 */

import {
  DEFAULT_EXPORT_SETTINGS,
  type InsertFit,
  type InsertRect,
  type MediaInsert,
  type ClipView,
  type ProjectClip,
  type ProjectData,
  type ProjectProvenance,
  type RenderRecord,
  type RecentProject,
  type SubtitleCue,
  type TranscriptData,
  type TranscriptWord,
  type WizardStep,
} from "./projectTypes";
import { DEFAULT_INSERT_RECT, MIN_INSERT_RECT_DIM } from "./insertTiming";
import { normalizeOutputDir } from "./filenameTemplate";
import { MIN_RENDERABLE_CLIP_SECONDS } from "./clipMath";
import { defaultProjectConfig, normalizeProjectConfig } from "./projectConfig";
import { isSafeSessionId } from "./sessionLayout";
import { isTauriRuntime } from "./media";

export { MIN_RENDERABLE_CLIP_SECONDS };

export const PROJECT_FORMAT = "tafseer-project";
/** Schema of full, self-contained `.tafseer` files (manual Save / Save As). */
export const PROJECT_SCHEMA_VERSION = 1;
/** Highest envelope schema this build reads: the desktop gate (see `sessionLayout.ts`). */
export const GATE_SCHEMA_VERSION = 2;
export const PROJECT_EXTENSION = ".tafseer";

interface TafseerFile {
  format: typeof PROJECT_FORMAT;
  schemaVersion: number;
  app: string;
  savedAt: string;
  project: ProjectData;
}

export function suggestProjectFileName(project: Pick<ProjectData, "name">): string {
  const base = (project.name || "untitled")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${base || "untitled"}${PROJECT_EXTENSION}`;
}

export function serializeProject(project: ProjectData, pretty = true): string {
  // An empty history or provenance block is noise in the file: it carries no
  // information and would only grow the gate.
  const payload: ProjectData = {
    ...project,
    ...(project.renders && Object.keys(project.renders).length > 0
      ? {}
      : { renders: undefined }),
    ...(project.provenance && Object.keys(project.provenance).length > 0
      ? {}
      : { provenance: undefined }),
    ...(project.view && Object.keys(project.view).length > 0 ? {} : { view: undefined }),
  };
  const file: TafseerFile = {
    format: PROJECT_FORMAT,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    app: "Tafseer Clipper",
    savedAt: new Date().toISOString(),
    project: payload,
  };
  return pretty ? JSON.stringify(file, null, 2) : JSON.stringify(file);
}

/* -------------------------------------------------------------------------- */
/* Parsing / validation                                                        */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function normalizeStep(value: unknown): WizardStep {
  return value === 2 || value === 3 || value === 4 ? value : 1;
}

function normalizeCues(value: unknown): SubtitleCue[] {
  if (!Array.isArray(value)) return [];
  const cues: SubtitleCue[] = [];
  value.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    let start = Math.max(0, num(raw.start, 0));
    let end = Math.max(0, num(raw.end, start));
    if (end < start) [start, end] = [end, start];
    // A zero-length cue can never be burned in — drop it instead of keeping it.
    if (end - start <= 0) return;
    cues.push({
      id: str(raw.id, `cue-${index}`),
      start,
      end,
      arabic: str(raw.arabic),
      thai: str(raw.thai),
      ...(raw.reviewed === true ? { reviewed: true } : {}),
      ...(raw.edited === true ? { edited: true } : {}),
      ...(raw.source ? { source: str(raw.source) } : {}),
      ...(raw.reference ? { reference: str(raw.reference) } : {}),
      ...(typeof raw.confidence === "number" ? { confidence: raw.confidence } : {}),
      ...(raw.originalText ? { originalText: str(raw.originalText) } : {}),
      ...(raw.translation ? { translation: str(raw.translation) } : {}),
    });
  });
  return cues;
}

function normalizeInsertRect(value: unknown): InsertRect {
  if (!isRecord(value)) return { ...DEFAULT_INSERT_RECT };
  const width = Math.min(1, Math.max(MIN_INSERT_RECT_DIM, num(value.width, 1)));
  const height = Math.min(1, Math.max(MIN_INSERT_RECT_DIM, num(value.height, 1)));
  const x = Math.min(1 - width, Math.max(0, num(value.x, 0)));
  const y = Math.min(1 - height, Math.max(0, num(value.y, 0)));
  return { x, y, width, height };
}

function normalizeInsertFit(value: unknown, kind: "image" | "video"): InsertFit {
  if (value === "cover" || value === "blur-fill" || value === "contain") return value;
  return kind === "video" ? "cover" : "blur-fill";
}

function normalizeInserts(value: unknown): MediaInsert[] {
  if (!Array.isArray(value)) return [];
  const items: MediaInsert[] = [];
  value.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const kind = raw.kind === "image" ? "image" : raw.kind === "video" ? "video" : null;
    const path = str(raw.path).trim();
    // `blob:` and `data:` URLs only live as long as the page that made them.
    // A saved file must not carry one: the insert could never be found again.
    // The browser build has no session folder and no other option, so it keeps
    // them for the length of the session.
    if (!kind || !path) return;
    if (/^https?:/i.test(path)) return;
    if (/^(blob:|data:)/i.test(path) && isDesktopRuntime()) return;
    let start = Math.max(0, num(raw.start, 0));
    let end = Math.max(0, num(raw.end, start));
    if (end < start) [start, end] = [end, start];
    if (end - start <= 0) return;
    const sourceDuration =
      kind === "video" && typeof raw.sourceDuration === "number" && Number.isFinite(raw.sourceDuration) && raw.sourceDuration > 0
        ? raw.sourceDuration
        : null;
    const sourceStart =
      kind === "video" ? Math.max(0, num(raw.sourceStart, 0)) : 0;
    const fade =
      typeof raw.fade === "number" && Number.isFinite(raw.fade)
        ? Math.min(2, Math.max(0, raw.fade))
        : 0;
    items.push({
      id: str(raw.id, `insert-${index}`),
      kind,
      path,
      name: str(raw.name) || path.split(/[\\/]/).pop() || "insert",
      start,
      end,
      sourceStart,
      sourceDuration,
      rect: normalizeInsertRect(raw.rect),
      fit: normalizeInsertFit(raw.fit, kind),
      muted: raw.muted !== false,
      ...(fade > 0 ? { fade } : {}),
      ...(typeof raw.naturalWidth === "number" && Number.isFinite(raw.naturalWidth)
        ? { naturalWidth: raw.naturalWidth }
        : {}),
      ...(typeof raw.naturalHeight === "number" && Number.isFinite(raw.naturalHeight)
        ? { naturalHeight: raw.naturalHeight }
        : {}),
    });
  });
  return items.sort((a, b) => a.start - b.start || a.end - b.end);
}

function normalizeClips(value: unknown): ProjectClip[] {
  if (!Array.isArray(value)) return [];
  const clips: ProjectClip[] = [];
  value.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    let start = Math.max(0, num(raw.start, 0));
    let end = Math.max(0, num(raw.end, start));
    if (end < start) [start, end] = [end, start];
    // The sidecar rejects zero-length / sub-0.5 s clips with a 422 that fails
    // the whole batch, so a degenerate clip is dropped while loading.
    if (end - start < MIN_RENDERABLE_CLIP_SECONDS) return;
    let speechStart = Math.max(0, num(raw.speechStart, start));
    let speechEnd = Math.max(0, num(raw.speechEnd, end));
    if (speechEnd < speechStart) [speechStart, speechEnd] = [speechEnd, speechStart];
    clips.push({
      id: str(raw.id, `clip-${index}`),
      title: str(raw.title, `Clip ${index + 1}`),
      rationale: str(raw.rationale),
      start,
      end,
      speechStart,
      speechEnd,
      approved: raw.approved === true,
      createdAt: num(raw.createdAt, Date.now()),
      // A clip saved before the speech bounds were stored separately has no
      // `speechStart`/`speechEnd`. Marking it keeps the cut buffer from
      // padding it a second time (audit B11) without flagging modern clips
      // saved with `autoPad: false` or a 0 s cut buffer.
      ...(raw.legacyBounds === true
        ? { legacyBounds: true }
        : raw.speechStart === undefined && raw.speechEnd === undefined
          ? { legacyBounds: true }
          : {}),
      ...(raw.skipSubtitles === true ? { skipSubtitles: true } : {}),
    });
  });
  return clips;
}

/** Read the "what produced this session" block. */
function normalizeProvenance(value: unknown): ProjectProvenance | null {
  if (!isRecord(value)) return null;
  const result: ProjectProvenance = {};
  if (isRecord(value.transcription)) {
    result.transcription = {
      mode: str(value.transcription.mode, "unknown"),
      model: strOrNull(value.transcription.model),
    };
  }
  if (isRecord(value.analysis)) {
    result.analysis = {
      mode: str(value.analysis.mode, "unknown"),
      model: strOrNull(value.analysis.model),
    };
  }
  if (isRecord(value.decisionSlot)) {
    result.decisionSlot = {
      model: strOrNull(value.decisionSlot.model),
      format: strOrNull(value.decisionSlot.format),
    };
  }
  if (value.stylePresetId !== undefined) result.stylePresetId = strOrNull(value.stylePresetId);
  if (value.promptPresetId !== undefined) result.promptPresetId = strOrNull(value.promptPresetId);
  return Object.keys(result).length > 0 ? result : null;
}

/** Read the "where the editor was" block. */
function normalizeClipViews(value: unknown): Record<string, ClipView> | null {
  if (!isRecord(value)) return null;
  const views: Record<string, ClipView> = {};
  for (const [clipId, raw] of Object.entries(value)) {
    if (!isRecord(raw)) continue;
    views[clipId] = {
      ...(typeof raw.playhead === "number" && Number.isFinite(raw.playhead)
        ? { playhead: Math.max(0, raw.playhead) }
        : {}),
      ...(raw.activeCueId !== undefined
        ? { activeCueId: strOrNull(raw.activeCueId) }
        : {}),
    };
  }
  return Object.keys(views).length > 0 ? views : null;
}

/** Read the render history block. */
function normalizeRenders(value: unknown): Record<string, RenderRecord> | null {
  if (!isRecord(value)) return null;
  const renders: Record<string, RenderRecord> = {};
  for (const [clipId, raw] of Object.entries(value)) {
    if (!isRecord(raw)) continue;
    renders[clipId] = {
      status: raw.status === "error" ? "error" : "done",
      renderedAt: num(raw.renderedAt, 0),
      outputPath: strOrNull(raw.outputPath),
      srtPath: strOrNull(raw.srtPath),
      encoder: strOrNull(raw.encoder),
      detail: strOrNull(raw.detail),
    };
  }
  return Object.keys(renders).length > 0 ? renders : null;
}

function normalizeWords(value: unknown): TranscriptWord[] | undefined {  if (!Array.isArray(value) || value.length === 0) return undefined;
  const words: TranscriptWord[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const text = str(item.text).trim();
    if (!text) continue;
    const start = typeof item.start === "number" && Number.isFinite(item.start) ? Math.max(0, item.start) : null;
    const end = typeof item.end === "number" && Number.isFinite(item.end) ? Math.max(0, item.end) : null;
    if (start === null || end === null) continue;
    words.push({ text, start, end: Math.max(start, end) });
  }
  return words.length > 0 ? words : undefined;
}

export function normalizeTranscript(value: unknown): TranscriptData | null {
  if (!isRecord(value) || !Array.isArray(value.segments)) return null;
  return {
    language: strOrNull(value.language),
    languageProbability:
      typeof value.languageProbability === "number" ? value.languageProbability : null,
    segments: value.segments.filter(isRecord).map((segment, index) => {
      const words = normalizeWords(segment.words);
      return {
        id: num(segment.id, index),
        start: num(segment.start, 0),
        end: num(segment.end, 0),
        text: str(segment.text),
        language: strOrNull(segment.language),
        ...(typeof segment.sentence_id === "number"
          ? { sentence_id: segment.sentence_id }
          : {}),
        ...(typeof segment.source === "string" ? { source: segment.source } : {}),
        ...(typeof segment.reference === "string" ? { reference: segment.reference } : {}),
        ...(typeof segment.confidence === "number"
          ? { confidence: segment.confidence }
          : {}),
        ...(typeof segment.original_text === "string"
          ? { original_text: segment.original_text }
          : {}),
        ...(typeof segment.translation === "string"
          ? { translation: segment.translation }
          : {}),
        ...(words ? { words } : {}),
      };
    }),
    // Keep the precomputed waveform envelope so a resumed project does not have
    // to decode the 16 kHz WAV again; drop non-finite samples.
    peaks: Array.isArray(value.peaks)
      ? value.peaks.filter((peak): peak is number => typeof peak === "number" && Number.isFinite(peak))
      : undefined,
  };
}

/**
 * Render-queue selection (additive): null/absent means "every approved clip",
 * an explicit array — even empty — is the editor's own selection. Stale ids
 * are harmless: consumers intersect them with the current approved clips.
 */
function normalizeSelectedClipIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  return Array.from(new Set(ids));
}

function normalizeProject(raw: unknown): ProjectData {
  if (!isRecord(raw)) throw new Error("The project payload is not an object.");
  if (!isRecord(raw.project)) {
    throw new Error("This file does not contain a .tafseer project.");
  }
  const project = raw.project;
  const exportRaw = isRecord(project.export) ? project.export : {};

  const subtitles: Record<string, SubtitleCue[]> = {};
  if (isRecord(project.subtitles)) {
    for (const [clipId, cues] of Object.entries(project.subtitles)) {
      subtitles[clipId] = normalizeCues(cues);
    }
  }

  let inserts: Record<string, MediaInsert[]> | undefined;
  if (isRecord(project.inserts)) {
    const parsedInserts: Record<string, MediaInsert[]> = {};
    for (const [clipId, list] of Object.entries(project.inserts)) {
      const normalized = normalizeInserts(list);
      if (normalized.length > 0) parsedInserts[clipId] = normalized;
    }
    if (Object.keys(parsedInserts).length > 0) inserts = parsedInserts;
  }

  // The session's own settings block. It is validated against the global
  // defaults, so a malformed block is dropped and the session keeps following
  // the globals instead of rendering with a half-read style.
  const config = normalizeProjectConfig(project.config, defaultProjectConfig());

  const provenance = normalizeProvenance(project.provenance);
  const renders = normalizeRenders(project.renders);
  const view = normalizeClipViews(project.view);

  const rawSourcePath = strOrNull(project.sourcePath);
  const safeSourcePath = rawSourcePath && !/^https?:/i.test(rawSourcePath) ? rawSourcePath : null;
  const rawId = str(project.id);
  const safeId = rawId && isSafeSessionId(rawId) ? rawId : crypto.randomUUID();

  return {
    schemaVersion: 1,
    id: safeId,
    name: str(project.name, "Untitled session"),
    ...(project.mode === "subtitle-only"
      ? { mode: "subtitle-only" as const }
      : project.mode === "lecture"
        ? { mode: "lecture" as const }
        : {}),
    sourcePath: safeSourcePath,
    sourceFileName: strOrNull(project.sourceFileName),
    // Additive field: absent in every project saved before it existed.
    ...(typeof project.sourceSize === "number" && Number.isFinite(project.sourceSize)
      ? { sourceSize: project.sourceSize }
      : {}),
    ...(typeof project.sourceWidth === "number" &&
    Number.isFinite(project.sourceWidth) &&
    project.sourceWidth > 0
      ? { sourceWidth: Math.round(project.sourceWidth) }
      : {}),
    ...(typeof project.sourceHeight === "number" &&
    Number.isFinite(project.sourceHeight) &&
    project.sourceHeight > 0
      ? { sourceHeight: Math.round(project.sourceHeight) }
      : {}),
    duration:
      typeof project.duration === "number" && Number.isFinite(project.duration)
        ? project.duration
        : null,
    step: normalizeStep(project.step),
    transcriptId: strOrNull(project.transcriptId),
    transcript: normalizeTranscript(project.transcript),
    audioPath: strOrNull(project.audioPath),
    basePrompt: str(project.basePrompt),
    promptPresetId: strOrNull(project.promptPresetId),
    sessionGuide: str(project.sessionGuide),
    clips: normalizeClips(project.clips),
    // Additive field: absent in every project saved before it existed.
    trashedClips: normalizeClips(project.trashedClips).slice(-20),
    selectedClipId: strOrNull(project.selectedClipId),
    subtitles,
    ...(inserts ? { inserts } : {}),
    export: {
      resolution:
        exportRaw.resolution === "1920x1080" ? "1920x1080" : DEFAULT_EXPORT_SETTINGS.resolution,
      framing: exportRaw.framing === "center-crop" ? "center-crop" : "blur-fill",
      useNvenc: exportRaw.useNvenc !== false,
      exportSrt: exportRaw.exportSrt !== false,
      filenameTemplate: str(
        exportRaw.filenameTemplate,
        DEFAULT_EXPORT_SETTINGS.filenameTemplate,
      ),
      outputDir: normalizeOutputDir(strOrNull(exportRaw.outputDir)),
      selectedClipIds: normalizeSelectedClipIds(exportRaw.selectedClipIds),
    },
    createdAt: num(project.createdAt, Date.now()),
    updatedAt: num(project.updatedAt, Date.now()),
    // Sessions saved before this field existed inherit updatedAt so their
    // Today/Yesterday grouping keeps working.
    lastActivityAt: num(project.lastActivityAt, num(project.updatedAt, Date.now())),
    // Additive block: absent in every project saved before it existed. When it
    // is present it is the session's own settings; when it is missing the
    // session follows the global defaults.
    ...(config ? { config } : {}),
    ...(provenance ? { provenance } : {}),
    ...(renders && Object.keys(renders).length > 0 ? { renders } : {}),
    ...(view && Object.keys(view).length > 0 ? { view } : {}),
  };
}

export function parseProjectFile(text: string): ProjectData {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("This file is not valid JSON.");
  }
  return parseProjectPayload(payload);
}

/**
 * Whether an opened file was a session gate whose companions are missing.
 *
 * A gate is the session's mutable state; its transcript lives in a separate
 * file beside it. A gate opened on its own therefore has no transcript, and
 * the editor has to say so instead of showing an empty session as if the
 * lecture had never been transcribed.
 */
export function gateWithoutCompanions(text: string): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(payload)) return false;
  if (!isRecord(payload.companions)) return false;
  const transcriptId = payload.companions.transcriptId;
  return typeof transcriptId === "string" && transcriptId.length > 0;
}

/** Validate and normalize an already-parsed envelope (full file or desktop gate). */
export function parseProjectPayload(payload: unknown): ProjectData {
  if (!isRecord(payload) || payload.format !== PROJECT_FORMAT) {
    throw new Error("This is not a Tafseer Clipper .tafseer project file.");
  }
  if (num(payload.schemaVersion, 0) > GATE_SCHEMA_VERSION) {
    throw new Error(
      "This project was saved by a newer app version. Update Tafseer Clipper and try again.",
    );
  }
  return normalizeProject(payload);
}

export function toRecentProject(project: ProjectData): RecentProject {
  return {
    id: project.id,
    name: project.name,
    ...(project.mode === "subtitle-only" ? { mode: "subtitle-only" as const } : {}),
    sourceFileName: project.sourceFileName,
    step: project.step,
    duration: project.duration,
    clipCount: project.clips.length,
    updatedAt: project.updatedAt,
    lastActivityAt: project.lastActivityAt,
  };
}

/* -------------------------------------------------------------------------- */
/* Disk I/O                                                                    */
/* -------------------------------------------------------------------------- */

interface SaveFileHandle {
  createWritable(): Promise<{
    write(data: string | Blob): Promise<void>;
    close(): Promise<void>;
  }>;
}

interface OpenFileHandle {
  getFile(): Promise<File>;
}

interface FilePickerAcceptType {
  description?: string;
  accept: Record<string, string[]>;
}

interface WindowWithFileSystemAccess extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: FilePickerAcceptType[];
  }) => Promise<SaveFileHandle>;
  showOpenFilePicker?: (options?: {
    types?: FilePickerAcceptType[];
    multiple?: boolean;
  }) => Promise<OpenFileHandle[]>;
}

const PROJECT_PICKER_TYPES: FilePickerAcceptType[] = [
  {
    description: "Tafseer Clipper project",
    accept: { "application/json": [PROJECT_EXTENSION] },
  },
];

function downloadText(
  text: string,
  fileName: string,
  mimeType = "application/json",
): void {
  const blob = new Blob([text], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

export interface SaveTextOptions {
  /** Browser file-picker description for the type. */
  description: string;
  /** Desktop save-dialog filter label, e.g. `Tafseer Project (*.tafseer)`. */
  filterName: string;
  /** Extension without the dot, e.g. `tafseer`. */
  extension: string;
  /** MIME type used by the anchor-download fallback. */
  mimeType: string;
}

async function writeProjectAtomicDesktop(filePath: string, contents: string): Promise<void> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("write_project_file_atomic", { path: filePath, contents });
    return;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missingCommand =
      /command\s+write_project_file_atomic\s+not\s+found|unknown\s+command/i.test(message);
    if (!missingCommand) throw error;
  }
  const fs = await import("@tauri-apps/plugin-fs");
  await fs.writeTextFile(filePath, contents);
}

/**
 * Save a text file through the same chain as projects: desktop save dialog →
 * File System Access picker → anchor download. Returns `"saved"` or
 * `"cancelled"` (picker dismissed).
 */
export async function saveTextFile(
  text: string,
  fileName: string,
  options: SaveTextOptions,
): Promise<"saved" | "cancelled"> {
  if (isDesktopRuntime()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const selected = await save({
      defaultPath: fileName,
      filters: [{ name: options.filterName, extensions: [options.extension] }],
    });
    if (!selected) return "cancelled";
    if (options.extension === "tafseer") {
      await writeProjectAtomicDesktop(selected, text);
    } else {
      const { writeTextFile } = await import("@tauri-apps/plugin-fs");
      await writeTextFile(selected, text);
    }
    return "saved";
  }

  const picker = (window as WindowWithFileSystemAccess).showSaveFilePicker;

  if (typeof picker === "function") {
    try {
      const handle = await picker.call(window, {
        suggestedName: fileName,
        types: [
          {
            description: options.description,
            accept: { [options.mimeType]: [`.${options.extension}`] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return "saved";
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
      throw error;
    }
  }

  downloadText(text, fileName, options.mimeType);
  return "saved";
}

/**
 * Save the project to disk. Returns `"saved"` or `"cancelled"` (picker dismissed).
 */
export async function saveProjectFile(project: ProjectData): Promise<"saved" | "cancelled"> {
  return saveTextFile(serializeProject(project), suggestProjectFileName(project), {
    description: "Tafseer Clipper project",
    filterName: "Tafseer Project (*.tafseer)",
    extension: "tafseer",
    mimeType: "application/json",
  });
}

function pickFileWithInput(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = `${PROJECT_EXTENSION},application/json`;
    input.style.display = "none";
    input.addEventListener("change", () => {
      const file = input.files?.[0] ?? null;
      input.remove();
      resolve(file);
    });
    input.addEventListener("cancel", () => {
      input.remove();
      resolve(null);
    });
    document.body.appendChild(input);
    input.click();
  });
}

/** A session opened from a file, with what came with it. */
export interface OpenedProject {
  project: ProjectData;
  /**
   * `"missing"` when the file was a session gate whose transcript was not
   * beside it, so the editor can say the transcript is gone.
   */
  transcriptStatus: "none" | "attached" | "missing" | "mismatch";
}

function prepareExternalProject(project: ProjectData): ProjectData {
  // External `.tafseer` files may come from another machine or collide with a
  // managed session id — mint a fresh id if invalid/colliding and clear foreign outputDir.
  const existingIds = new Set(listAutosavedProjectIds());
  const needsFreshId = !isSafeSessionId(project.id) || existingIds.has(project.id);
  return {
    ...project,
    id: needsFreshId ? crypto.randomUUID() : project.id,
    export: {
      ...project.export,
      outputDir: null,
    },
  };
}

/** Open a `.tafseer` file from disk. Returns `null` when the picker is dismissed. */
export async function openProjectFile(): Promise<OpenedProject | null> {
  if (isDesktopRuntime()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const { readTextFile } = await import("@tauri-apps/plugin-fs");
    const selected = await open({
      filters: [{ name: "Tafseer Project (*.tafseer)", extensions: ["tafseer"] }],
      multiple: false,
    });
    if (!selected || Array.isArray(selected)) {
      if (!selected) return null;
    }
    const path = Array.isArray(selected) ? selected[0] : selected;
    if (!path) return null;
    const text = await readTextFile(path);
    return {
      project: prepareExternalProject(parseProjectFile(text)),
      transcriptStatus: gateWithoutCompanions(text) ? "missing" : "none",
    };
  }

  const picker = (window as WindowWithFileSystemAccess).showOpenFilePicker;

  if (typeof picker === "function") {
    try {
      const [handle] = await picker.call(window, {
        types: PROJECT_PICKER_TYPES,
        multiple: false,
      });
      if (!handle) return null;
      const file = await handle.getFile();
      const text = await file.text();
      return {
        project: prepareExternalProject(parseProjectFile(text)),
        transcriptStatus: gateWithoutCompanions(text) ? "missing" : "none",
      };
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return null;
      throw error;
    }
  }

  const file = await pickFileWithInput();
  if (!file) return null;
  const text = await file.text();
  return {
    project: prepareExternalProject(parseProjectFile(text)),
    transcriptStatus: gateWithoutCompanions(text) ? "missing" : "none",
  };
}

/* -------------------------------------------------------------------------- */
/* Auto-save journal (localStorage)                                            */
/* -------------------------------------------------------------------------- */

export const AUTOSAVE_PREFIX = "tafseer.autosave.v1.";

function autosaveKey(projectId: string): string {
  return `${AUTOSAVE_PREFIX}${projectId}`;
}

export function writeAutosave(project: ProjectData): boolean {
  // In the desktop runtime sessions live in the session store (see
  // projectStorage.ts); this journal is the browser-only fallback.
  if (isDesktopRuntime()) return true;
  const payload = serializeProject({ ...project, updatedAt: Date.now() }, false);
  try {
    localStorage.setItem(autosaveKey(project.id), payload);
    return true;
  } catch (error) {
    // Browser fallback: evict oldest entries by `updatedAt` on quota exhaustion.
    if (error instanceof DOMException && error.name === "QuotaExceededError") {
      try {
        const entries: Array<{ key: string; updatedAt: number }> = [];
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i);
          if (!key?.startsWith(AUTOSAVE_PREFIX) || key === autosaveKey(project.id)) continue;
          let updatedAt = 0;
          try {
            const parsed = JSON.parse(localStorage.getItem(key) ?? "null") as {
              project?: { updatedAt?: unknown };
            } | null;
            if (typeof parsed?.project?.updatedAt === "number") {
              updatedAt = parsed.project.updatedAt;
            }
          } catch {
            /* Unparseable entry is evicted first. */
          }
          entries.push({ key, updatedAt });
        }
        entries.sort((a, b) => a.updatedAt - b.updatedAt);
        for (const entry of entries) {
          localStorage.removeItem(entry.key);
          try {
            localStorage.setItem(autosaveKey(project.id), payload);
            return true;
          } catch {
            /* Keep evicting older entries until the save fits. */
          }
        }
        return false;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function readAutosave(projectId: string): ProjectData | null {
  try {
    const raw = localStorage.getItem(autosaveKey(projectId));
    if (!raw) return null;
    return parseProjectFile(raw);
  } catch {
    return null;
  }
}

export function deleteAutosave(projectId: string): void {
  try {
    localStorage.removeItem(autosaveKey(projectId));
  } catch {
    /* Storage unavailable — nothing to clean up. */
  }
}

export function listAutosavedProjectIds(): string[] {
  const ids: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(AUTOSAVE_PREFIX)) ids.push(key.slice(AUTOSAVE_PREFIX.length));
    }
  } catch {
    /* Storage unavailable. */
  }
  return ids;
}

/* -------------------------------------------------------------------------- */
/* Runtime detection                                                           */
/* -------------------------------------------------------------------------- */

/**
 * `true` when the renderer runs inside the Tauri shell, where sessions live in
 * the desktop session store (see `projectStorage.ts`). Plain-browser builds
 * keep the localStorage journal instead.
 */
export function isDesktopRuntime(): boolean {
  return isTauriRuntime();
}

