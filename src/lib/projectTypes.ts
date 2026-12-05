/**
 * Project domain types shared by the Zustand stores, the `.tafseer` file
 * serializer and the React shell. Kept dependency-free so both the store layer
 * and the file layer can import it without cycles.
 */

export type WizardStep = 1 | 2 | 3 | 4;

export type ProjectMode = "lecture" | "subtitle-only";

export const SUBTITLE_ONLY_FILENAME_TEMPLATE = "{LectureName}_subtitled.mp4";

export type AspectRatio = "16:9" | "9:16";

export type FramingMode = "blur-fill" | "center-crop";

/** One label per framing concept, shared by Steps 3 and 4 (panel + queue rows). */
export const FRAMING_LABELS: Record<FramingMode, string> = {
  "blur-fill": "Blur fill",
  "center-crop": "Center crop",
};

export type Resolution = "1920x1080" | "1080x1920";

export interface TranscriptWord {
  text: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  id: number;
  start: number;
  end: number;
  text: string;
  language?: string | null;
  /** Stage-1 enrichment: sentence group for Thai lines. */
  sentence_id?: number | null;
  /** Arabic passage provenance: quran | hadith | quote | stt. */
  source?: string | null;
  /** Qur'an/hadith reference hint, e.g. "2:153". */
  reference?: string | null;
  confidence?: number | null;
  /** The original Thai transliteration, kept for Restore. */
  original_text?: string | null;
  /** Qur'an translation used as a review reference (never burned in). */
  translation?: string | null;
  /** Optional word-level timestamps from STT. */
  words?: TranscriptWord[] | null;
}

export interface TranscriptData {
  language: string | null;
  languageProbability?: number | null;
  segments: TranscriptSegment[];
  /**
   * Downsampled waveform envelope (0..1) returned by `/extract-and-transcribe`.
   * Lets the Step-2 waveform render without decoding the full PCM WAV in memory.
   */
  peaks?: number[];
}

export interface ProjectClip {
  id: string;
  title: string;
  rationale: string;
  /** Final cut start in seconds: the speech start minus the auto-pad buffer. */
  start: number;
  /** Final cut end in seconds: the speech end plus the auto-pad buffer. */
  end: number;
  /** Raw speech bounds proposed by the AI, before the cut buffer is applied. */
  speechStart: number;
  speechEnd: number;
  approved: boolean;
  createdAt: number;
  /**
   * The clip was saved before the speech bounds were stored separately, so its
   * bounds are the padded ones. Re-padding it would shrink it twice, so the
   * cut buffer leaves it alone (audit B11).
   */
  legacyBounds?: boolean;
  /** Editor explicitly opted out of burned-in subtitles (and .SRT) for this clip. */
  skipSubtitles?: boolean;
}

export interface SubtitleCue {
  id: string;
  start: number;
  end: number;
  arabic: string;
  thai: string;
  /** The editor has proof-read this line. Cleared when the text is edited. */
  reviewed?: boolean;
  /** The editor manually modified, split, merged, or retimed this line. */
  edited?: boolean;
  /** Arabic-only cue provenance (Quran verification / AI suggestion). */
  source?: string;
  reference?: string;
  confidence?: number;
  originalText?: string;
  /** Review-only translation; not rendered in the burn-in. */
  translation?: string;
}

export type InsertKind = "image" | "video";

export type InsertFit = "cover" | "blur-fill" | "contain";

/** Normalized 0..1 position and size inside the export canvas. */
export interface InsertRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MediaInsert {
  id: string;
  kind: InsertKind;
  path: string;
  name: string;
  /** Clip-relative start in seconds. */
  start: number;
  /** Clip-relative end in seconds. */
  end: number;
  /** Offset into the insert video when trimmed from the front (seconds, 0 for images). */
  sourceStart: number;
  /** Natural video duration in seconds, or null for still images. */
  sourceDuration: number | null;
  rect: InsertRect;
  fit: InsertFit;
  /** Muted by default so the lecturer's audio remains uninterrupted. */
  muted: boolean;
  /** Optional fade in/out duration in seconds (0 = hard cut). */
  fade?: number;
  naturalWidth?: number | null;
  naturalHeight?: number | null;
}

export interface ProjectExportSettings {
  resolution: Resolution;
  framing: FramingMode;
  useNvenc: boolean;
  exportSrt: boolean;
  filenameTemplate: string;
  outputDir: string | null;
  /**
   * Render-queue selection: ids of the approved clips to render, in queue
   * order. Absent or null means every approved clip (sessions saved before
   * this field existed); an empty array means nothing is selected.
   */
  selectedClipIds?: string[] | null;
}

/**
 * The editorial settings a session was created with, snapshotted so the
 * session keeps its own look and rules no matter what the global defaults do
 * afterwards. Absent in projects saved before this field existed: those
 * sessions fall back to the global defaults.
 */
export interface ProjectConfig {
  /** Arabic (Qur'anic) subtitle typography. */
  arabic: ProjectStyle & { lineHeightPad: number };
  /** Thai subtitle typography. */
  thai: ProjectStyle;
  /** Seconds of headroom kept before and after detected speech. */
  cutBufferSeconds: number;
  /** Whether the cut buffer padding is applied at all. */
  autoPad: boolean;
  /** Characters per subtitle line. */
  maxCharsPerLine: number;
  /** Physical lines per subtitle cue. */
  subtitleMaxLines: 1 | 2;
  /** Language the transcript and clip finding run in. */
  language: string;
  /**
   * The spelling rules this session uses. Snapshotted from the global
   * dictionary at creation and editable per session, so a re-transcribe
   * applies the same rules the session was made with.
   */
  glossary: Array<{ id: string; find: string; replace: string; enabled: boolean }>;
  /**
   * The style preset this session was last given, for provenance only. The
   * preset may be deleted later; the session keeps the style values.
   */
  stylePresetId?: string | null;
  /**
   * The editor chose the aspect ratio by hand, so the app must not overwrite
   * it by matching the lecture's own dimensions.
   */
  resolutionLocked?: boolean;
}

export interface ProjectStyle {
  fontFamily: string;
  fontSize: number;
  color: string;
  outlineWidth: number;
  outlineColor: string;
  boxOpacity: number;
  bold: boolean;
  /** Vertical move from the default anchor, in export-frame pixels. */
  verticalOffset: number;
  /** Multiplier that keeps Arabic diacritics from clipping. */
  lineHeightPad?: number;
}

/**
 * Where the editor was in one clip.
 *
 * Purely a convenience: it restores the playhead and the selected line when
 * the session is reopened. It is written on the next real save, so moving the
 * playhead never marks the session as edited.
 */
export interface ClipView {
  /** Playhead position in the clip, in seconds. */
  playhead?: number;
  /** The subtitle line that was selected. */
  activeCueId?: string | null;
}

/** What happened to one clip in the last render attempt. */
export interface RenderRecord {
  status: "done" | "error";
  renderedAt: number;
  outputPath: string | null;
  srtPath: string | null;
  /** The encoder that produced the file, for diagnostics only. */
  encoder: string | null;
  detail: string | null;
}

/**
 * What produced this session. Informational only: it records what ran, never
 * what should run. A re-run uses the current engine by design.
 */
export interface ProjectProvenance {
  transcription?: { mode: string; model: string | null };
  analysis?: { mode: string; model: string | null };
  decisionSlot?: { model: string | null; format: string | null };
  stylePresetId?: string | null;
  promptPresetId?: string | null;
}

export interface ProjectData {
  /** `.tafseer` schema version for forward/backward compatibility. */
  schemaVersion: 1;
  id: string;
  name: string;
  /**
   * Workflow mode: `"lecture"` (default, omitted in older saves) cuts a long
   * video into clips in Step 2; `"subtitle-only"` treats the whole video as one
   * pre-clipped item and jumps straight from Step 1 to Step 3.
   */
  mode?: ProjectMode;
  sourcePath: string | null;
  sourceFileName: string | null;
  /**
   * Source file size in bytes, when known. Additive: lets a future reconnect
   * match a moved lecture on another volume by size. Absent in older projects.
   */
  sourceSize?: number | null;
  /** Natural video dimensions in pixels, when probed. Additive. */
  sourceWidth?: number | null;
  sourceHeight?: number | null;
  /** Lecture duration in seconds, when known. */
  duration: number | null;
  step: WizardStep;
  transcriptId: string | null;
  transcript: TranscriptData | null;
  /**
   * 16 kHz mono WAV extracted by the sidecar. Kept for the project record;
   * the Step 2 waveform renders from `transcript.peaks` instead.
   */
  audioPath: string | null;
  basePrompt: string;
  promptPresetId: string | null;
  sessionGuide: string;
  clips: ProjectClip[];
  /**
   * Clips the editor explicitly discarded, most recent last (capped). They are
   * never shown or rendered; they only travel with a re-roll request as
   * `rejected_exemplars` so the AI learns what to avoid. Optional so projects
   * saved before this field still load.
   */
  trashedClips?: ProjectClip[];
  selectedClipId: string | null;
  /** Clip id -> bilingual cues. */
  subtitles: Record<string, SubtitleCue[]>;
  /** Clip id -> visual insert footage (images or videos) layered over the lecture. */
  inserts?: Record<string, MediaInsert[]>;
  export: ProjectExportSettings;
  createdAt: number;
  updatedAt: number;
  /**
   * Clock of real workflow activity (edits, step changes). Deliberately not
   * the auto-save clock: opening or re-saving a session never advances it, so
   * the sidebar's Today/Yesterday groups reflect actual work.
   */
  lastActivityAt: number;
  /**
   * The session's own editorial settings, snapshotted at creation. Absent in
   * older saves, which then follow the global defaults.
   */
  config?: ProjectConfig;
  /**
   * What produced this session: the transcription and analysis engines that
   * ran, and the presets in use. Informational only.
   */
  provenance?: ProjectProvenance;
  /**
   * The last render of each clip, keyed by clip id. Kept in the gate so the
   * export screen can show what was produced and where.
   */
  renders?: Record<string, RenderRecord>;
  /** Where the editor was in each clip, keyed by clip id. */
  view?: Record<string, ClipView>;
}

export interface RecentProject {
  id: string;
  name: string;
  mode?: ProjectMode;
  sourceFileName: string | null;
  step: WizardStep;
  duration: number | null;
  clipCount: number;
  updatedAt: number;
  /** Mirrors `ProjectData.lastActivityAt`; falls back to `updatedAt`. */
  lastActivityAt: number;
}

export function isSubtitleOnlyProject(
  project: Pick<ProjectData, "mode"> | null | undefined,
): boolean {
  return project?.mode === "subtitle-only";
}

export const DEFAULT_EXPORT_SETTINGS: ProjectExportSettings = {
  resolution: "1080x1920",
  framing: "blur-fill",
  useNvenc: true,
  exportSrt: true,
  filenameTemplate: "{LectureName}_Clip{01}_{Title}.mp4",
  outputDir: null,
};

export const STEP_LABELS: Record<WizardStep, string> = {
  1: "Upload",
  2: "Find Clips",
  3: "Subtitles",
  4: "Export",
};
