import { create } from "zustand";
import { persist } from "zustand/middleware";
import { toast } from "sonner";

import {
  DEFAULT_EXPORT_SETTINGS,
  SUBTITLE_ONLY_FILENAME_TEMPLATE,
  isSubtitleOnlyProject,
  type MediaInsert,
  type ClipView,
  type ProjectClip,
  type ProjectConfig,
  type ProjectData,
  type ProjectProvenance,
  type RenderRecord,
  type ProjectExportSettings,
  type ProjectMode,
  type RecentProject,
  type SubtitleCue,
  type TranscriptData,
  type WizardStep,
} from "@/lib/projectTypes";
import {
  buildFullVideoClip,
  effectiveTranscriptDuration,
  isFullVideoClip,
  resolutionForDimensions,
} from "@/lib/clipMath";
import { MIN_INSERT_SECONDS } from "@/lib/insertTiming";
import {
  deleteAutosave,
  isDesktopRuntime,
  readAutosave,
  toRecentProject,
  writeAutosave,
} from "@/lib/projectFile";
import { projectStorage } from "@/lib/projectStorage";
import { seedProjectConfig } from "@/lib/projectConfig";
import { normalizeOutputDir } from "@/lib/filenameTemplate";
import { probeMediaSrc, toMediaSrc } from "@/lib/media";
import {
  applyPendingResults,
  applyTaskResult as mergeTaskResult,
  type TaskResultPayload,
} from "@/lib/taskResults";
import { useSettingsStore, globalConfigSource } from "./settingsStore";

/** Discarded clips kept per project as negative examples for a re-roll. */
const MAX_TRASHED_CLIPS = 20;

export interface CreateProjectInput {
  name?: string;
  mode?: ProjectMode;
  sourcePath?: string | null;
  sourceFileName?: string | null;
  duration?: number | null;
}

export interface ProjectState {
  project: ProjectData | null;
  recentProjects: RecentProject[];
  /** Id of the most recently opened project; the Recent bar leads with it. */
  lastProjectId: string | null;
  autosavedAt: number | null;
  dirty: boolean;
  /** Set when the durable disk auto-save failed; cleared on the next success. */
  lastAutosaveError: string | null;
  /**
   * Reachability of the open project's source file, probed over the asset
   * protocol (the fs plugin scope cannot see removable drives). `"missing"`
   * drives the re-link banner; it never blocks trimming or the waveform.
   */
  sourceStatus: "ok" | "missing" | "checking" | "unknown";
  /**
   * Whether the open session's transcript could be found beside it.
   * `"missing"` means the session opened without its transcript, so the
   * waveform and the clip-finding input are gone; the banner offers to
   * transcribe it again.
   */
  transcriptStatus: "none" | "attached" | "missing" | "mismatch";

  createProject: (input?: CreateProjectInput) => ProjectData;
  openProject: (
    project: ProjectData,
    options?: { transcriptStatus?: ProjectState["transcriptStatus"] },
  ) => void;
  closeProject: () => void;
  /** Re-probe the open project's source file; safe to call repeatedly. */
  refreshSourceStatus: () => Promise<void>;
  /**
   * Re-point the open project at a moved/reconnected lecture WITHOUT touching
   * clips, subtitles, transcript or the project id (non-destructive re-link).
   */
  relinkSource: (input: { path: string; name: string; size?: number | null }) => void;
  updateProject: (patch: Partial<ProjectData>) => void;
  /**
   * Change the open session's own settings (styles, line rules, cut buffer).
   * The change is stored in the session, so it never reaches another session
   * and never changes the global defaults.
   */
  updateProjectConfig: (patch: Partial<ProjectConfig>) => void;
  /**
   * Record what a render produced for one clip. The history lives in the
   * session, so it survives a restart and shows up when the session is
   * reopened.
   */
  recordRender: (clipId: string, record: RenderRecord) => void;
  /** Record which engines produced this session. Informational only. */
  recordProvenance: (provenance: Partial<ProjectProvenance>) => void;
  setProjectMode: (
    mode: ProjectMode,
    options?: {
      replaceClips?: boolean;
      autoMatchResolution?: boolean;
      advanceToSubtitles?: boolean;
    },
  ) => void;
  setStep: (step: WizardStep) => void;

  setTranscript: (
    transcriptId: string,
    transcript: TranscriptData,
    duration: number | null,
  ) => void;
  setClips: (clips: ProjectClip[]) => void;
  addClips: (clips: ProjectClip[]) => void;
  updateClip: (id: string, patch: Partial<ProjectClip>) => void;
  approveClip: (id: string, approved: boolean) => void;
  removeClip: (id: string) => void;
  selectClip: (id: string | null) => void;
  setSubtitles: (clipId: string, cues: SubtitleCue[]) => void;
  setSubtitlesBatch: (patch: Record<string, SubtitleCue[]>) => void;
  setInserts: (clipId: string, inserts: MediaInsert[]) => void;
  setBasePrompt: (prompt: string) => void;
  setPromptPreset: (presetId: string | null) => void;
  setSessionGuide: (guide: string) => void;
  updateExportSettings: (patch: Partial<ProjectExportSettings>) => void;
  /** Apply the Settings → 4 · Export defaults to the active project only. */
  applyExportDefaults: (patch: Partial<ProjectExportSettings>) => void;
  /**
   * Merge a finished background-task result into the open project. A result
   * for any other project is journaled by the caller (see `taskResults`).
   */
  applyTaskResult: (projectId: string, payload: TaskResultPayload) => void;

  autosave: () => boolean;
  /** Queue the open session and wait until every queued save is on disk. */
  flushPendingSaves: (timeoutMs: number) => Promise<boolean>;
  /** Replace the list with the startup index, keeping the open session's entry. */
  mergeBootRecents: (list: RecentProject[]) => void;
  /**
   * Remember where the editor was in a clip. This is a convenience, not an
   * edit: it never marks the session as changed, so moving the playhead does
   * not trigger an auto-save.
   */
  setClipView: (clipId: string, view: ClipView) => void;
  resumeRecent: (projectId: string) => Promise<boolean>;
  removeRecent: (projectId: string) => void;
  /** Inline-rename a session (the open one or a listed recent). */
  renameSession: (projectId: string, name: string) => void;
  markSaved: () => void;
}

function stripExtension(fileName: string): string {
  return fileName.replace(/\.[^./\\]+$/, "");
}

/**
 * The session list shows every session. Nothing is evicted: a session that
 * drops out of view is still on disk and still in the index.
 */
function upsertRecent(list: RecentProject[], entry: RecentProject): RecentProject[] {
  const next = [entry, ...list.filter((item) => item.id !== entry.id)];
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Validate one persisted `recentProjects` entry (persist migrate/merge). */
function normalizeRecentProject(value: unknown): RecentProject | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  if (!id) return null;
  const step =
    record.step === 2 || record.step === 3 || record.step === 4 ? record.step : 1;
  const updatedAt = finiteNumber(record.updatedAt, Date.now());
  return {
    id,
    name: typeof record.name === "string" ? record.name : "Untitled session",
    ...(record.mode === "subtitle-only" ? { mode: "subtitle-only" as const } : {}),
    sourceFileName:
      typeof record.sourceFileName === "string" ? record.sourceFileName : null,
    step,
    duration:
      typeof record.duration === "number" && Number.isFinite(record.duration)
        ? record.duration
        : null,
    clipCount: Math.max(0, Math.round(finiteNumber(record.clipCount, 0))),
    updatedAt,
    lastActivityAt: finiteNumber(record.lastActivityAt, updatedAt),
  };
}

/** Revalidate a persisted recent-projects list instead of discarding it. */
function normalizeRecentProjects(value: unknown): RecentProject[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const entries: RecentProject[] = [];
  for (const item of value) {
    const entry = normalizeRecentProject(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries.sort((a, b) => b.updatedAt - a.updatedAt);
}

function touch(project: ProjectData, patch: Partial<ProjectData>): ProjectData {
  // A no-op patch (an effect writing back the values it just read) must not
  // advance the activity clock — only a real change counts as work.
  let changed = false;
  for (const key of Object.keys(patch) as (keyof ProjectData)[]) {
    if (project[key] !== patch[key]) {
      changed = true;
      break;
    }
  }
  const now = Date.now();
  return {
    ...project,
    ...patch,
    // A no-op patch keeps updatedAt too, so an unchanged session serializes to
    // the same snapshot and the writer skips it.
    updatedAt: changed ? now : project.updatedAt,
    // Workflow-activity clock for the sidebar's Today/Yesterday groups:
    // opening or auto-saving a session never advances it, only real edits
    // and step changes do.
    lastActivityAt: changed ? now : project.lastActivityAt,
  };
}

/**
 * Cue times are stored clip-relative (`cue.start = segment.start - clip.start`)
 * and `/render-batch` receives `subtitle_timebase: "clip"`, so any change of a
 * clip's start must shift that clip's cues by the same delta or the burned
 * subtitles drift silently. `delta` is `oldStart - newStart`.
 */
export const CUE_REBASE_EPSILON = 0.0005;
const MIN_CUE_WINDOW = 0.05;

/** Pure: shift one clip's cues by `delta`, drop out-of-range cues, and clamp straddlers into `[0, clipDuration]`. */
export function rebaseCuesForClip(
  subtitles: Record<string, SubtitleCue[]>,
  clipId: string,
  delta: number,
  clipDuration: number,
): Record<string, SubtitleCue[]> {
  if (!Number.isFinite(delta) || Math.abs(delta) < CUE_REBASE_EPSILON) return subtitles;
  const cues = subtitles[clipId];
  if (!cues || cues.length === 0) return subtitles;
  const duration = Math.max(0, clipDuration);
  if (duration < MIN_CUE_WINDOW) {
    return { ...subtitles, [clipId]: [] };
  }
  const shifted: SubtitleCue[] = [];
  let prevEnd = -0.02;
  for (const cue of cues) {
    const rawStart = cue.start + delta;
    const rawEnd = cue.end + delta;
    // Drop cues completely shifted before the new in-point, past the new end,
    // or clipped to a sub-frame sliver (< MIN_CUE_WINDOW).
    if (rawEnd < MIN_CUE_WINDOW || rawStart >= duration) continue;
    let start = Math.max(0, prevEnd + 0.02, rawStart);
    start = Math.min(start, Math.max(0, duration - MIN_CUE_WINDOW));
    if (start <= prevEnd + 0.001 && shifted.length > 0) continue;
    const end = Math.min(duration, Math.max(rawEnd, start + MIN_CUE_WINDOW));
    if (end - start <= 0) continue;
    shifted.push({ ...cue, start, end });
    prevEnd = end;
  }
  return { ...subtitles, [clipId]: shifted };
}

/** Shift cues for a clip whose start moved; a no-op below the epsilon. */
function rebaseCuesForMovedClip(
  subtitles: Record<string, SubtitleCue[]>,
  prev: ProjectClip | undefined,
  next: ProjectClip | undefined,
): Record<string, SubtitleCue[]> {
  if (!prev || !next) return subtitles;
  const delta = prev.start - next.start;
  return rebaseCuesForClip(subtitles, prev.id, delta, next.end - next.start);
}

/**
 * Pure: keep one clip's cues inside `[0, duration]`.
 *
 * Shortening a clip in Step 2 used to leave cues past the new end: they could
 * never be shown, the tail was silently skipped, and the only visible remedy
 * was "Build subtitles", which discards every hand edit. Cues that start after
 * the new end are dropped; the ones that straddle it are clamped so their text
 * still appears once. Returns the same object when nothing needed clamping.
 */
export function clampCuesToDuration(
  subtitles: Record<string, SubtitleCue[]>,
  clipId: string,
  duration: number,
): Record<string, SubtitleCue[]> {
  const cues = subtitles[clipId];
  if (!cues?.length) return subtitles;
  const limit = Math.max(0, duration);
  if (limit < MIN_CUE_WINDOW) {
    return { ...subtitles, [clipId]: [] };
  }
  const next: SubtitleCue[] = [];
  let prevEnd = -0.02;
  let changed = false;
  for (const cue of cues) {
    if (cue.start >= limit) {
      changed = true;
      continue;
    }
    const minStart = next.length > 0 ? prevEnd + 0.02 : 0;
    const desiredStart = Math.max(cue.start, minStart);
    const start = Math.min(desiredStart, Math.max(0, limit - MIN_CUE_WINDOW));
    if (next.length > 0 && start < minStart - 0.001) {
      changed = true;
      continue;
    }
    const end = Math.min(limit, Math.max(cue.end, start + MIN_CUE_WINDOW));
    if (end - start <= 0) {
      changed = true;
      continue;
    }
    if (start === cue.start && end === cue.end) {
      next.push(cue);
    } else {
      changed = true;
      next.push({ ...cue, start, end });
    }
    prevEnd = end;
  }
  if (!changed) return subtitles;
  return { ...subtitles, [clipId]: next };
}

/** Pure: shift one clip's inserts when clip.start moves, adjusting video `sourceStart`. */
export function rebaseInsertsForClip(
  insertsMap: Record<string, MediaInsert[]> | undefined,
  clipId: string,
  delta: number,
  clipDuration: number,
): Record<string, MediaInsert[]> | undefined {
  if (!insertsMap || !Number.isFinite(delta) || Math.abs(delta) < CUE_REBASE_EPSILON) {
    return insertsMap;
  }
  const items = insertsMap[clipId];
  if (!items || items.length === 0) return insertsMap;
  const duration = Math.max(0, clipDuration);
  if (duration < MIN_INSERT_SECONDS) {
    return { ...insertsMap, [clipId]: [] };
  }
  const shifted: MediaInsert[] = [];
  for (const item of items) {
    const rawStart = item.start + delta;
    const rawEnd = item.end + delta;
    if (rawEnd <= 0 || rawStart >= duration) continue;
    let sourceStart = item.sourceStart;
    if (rawStart < 0 && item.kind === "video") {
      const clippedFront = -rawStart;
      sourceStart = Math.max(0, sourceStart + clippedFront);
      if (item.sourceDuration !== null && sourceStart >= item.sourceDuration - MIN_INSERT_SECONDS) {
        continue;
      }
    }
    const start = Math.max(0, rawStart);
    const maxEndFromSource =
      item.kind === "video" && item.sourceDuration !== null
        ? start + Math.max(0, item.sourceDuration - sourceStart)
        : duration;
    const end = Math.min(duration, maxEndFromSource, rawEnd);
    if (end - start < MIN_INSERT_SECONDS) continue;
    shifted.push({ ...item, start, end, sourceStart });
  }
  return { ...insertsMap, [clipId]: shifted };
}

/** Pure: keep one clip's inserts inside `[0, duration]`. */
export function clampInsertsToDuration(
  insertsMap: Record<string, MediaInsert[]> | undefined,
  clipId: string,
  duration: number,
): Record<string, MediaInsert[]> | undefined {
  const items = insertsMap?.[clipId];
  if (!insertsMap || !items?.length) return insertsMap;
  const limit = Math.max(0, duration);
  const next: MediaInsert[] = [];
  let changed = false;
  for (const item of items) {
    if (item.start >= limit - MIN_INSERT_SECONDS) {
      changed = true;
      continue;
    }
    const end = Math.min(limit, item.end);
    if (end - item.start < MIN_INSERT_SECONDS) {
      changed = true;
      continue;
    }
    if (end !== item.end) {
      changed = true;
      next.push({ ...item, end });
    } else {
      next.push(item);
    }
  }
  if (!changed) return insertsMap;
  return { ...insertsMap, [clipId]: next };
}

export const useProjectStore = create<ProjectState>()(
  persist(
    (set, get) => ({
      project: null,
      recentProjects: [],
      autosavedAt: null,
      dirty: false,
      lastAutosaveError: null,
      lastProjectId: null,
      sourceStatus: "unknown",
      transcriptStatus: "none",

      createProject: (input = {}) => {
        // Save the outgoing project before replacing it: the debounced timer
        // would otherwise write whatever is current at fire time and silently
        // discard the outgoing project's last edits.
        if (get().project && get().dirty) get().autosave();
        const now = Date.now();
        const mode: ProjectMode =
          input.mode === "subtitle-only" ? "subtitle-only" : "lecture";
        const sourceFileName = input.sourceFileName ?? null;
        const name = input.name ?? (sourceFileName ? stripExtension(sourceFileName) : "Untitled session");
        const editor = useSettingsStore.getState().editor;
        const project: ProjectData = {
          schemaVersion: 1,
          id: crypto.randomUUID(),
          name,
          mode,
          sourcePath: input.sourcePath ?? null,
          sourceFileName,
          duration: input.duration ?? null,
          step: 1,
          transcriptId: null,
          transcript: null,
          audioPath: null,
          basePrompt: "You are a senior Thai Tafseer video editor. You cut long Thai Tafseer lectures (Thai speech with Arabic Qur'anic recitation, often transliterated into Thai script by the speech-to-text) into standalone social clips for a Thai Muslim audience.\n\nA GOOD clip:\n- Delivers ONE clear lesson, ruling, story, or reminder that a viewer can understand with no prior context.\n- Has a strong hook (a question, a verse, a story, a striking statement) and a clear takeaway or conclusion.\n- Is self-contained: if a name, verse, or event needs context, the passage itself must supply it. Avoid clips that only make sense after an earlier part of the lecture.\n- Prefers emotionally resonant, practical, shareable moments (hope, patience, trust in Allah, gratitude, moral stories, clear fiqh answers, reminders about death/the Hereafter) over admin, greetings, repetition, or filler.\n- When a passage contains Arabic Qur'anic recitation, include the whole recitation together with its Thai explanation. Do not split a recitation from the explanation that follows it.\n\nBOUNDARIES (decide these carefully):\n- Start where the actual point begins. Skip preparatory discussion, setup, or background that only makes sense with an earlier part of the lecture, unless that sentence is needed for the clip to be understood on its own.\n- End at the point's conclusion or final takeaway. Stop before the lecturer moves on to the next point, the next verse, a new story, or the consequences/follow-up of the same point.\n- Never cut mid-sentence or mid-recitation. Start and end on complete sentences. If a sentence is very long, include it whole rather than truncating.\n- When in doubt between two possible end points, choose the earlier one that still contains the complete point and its conclusion.\n\nDO NOT propose clips that:\n- Are greetings, announcements, fundraising, or channel admin.\n- Are only Qur'anic recitation with no explanation, or only Thai filler / repetition.\n- End before the lesson reaches its conclusion.\n- Bundle two or more unrelated points into one clip.\n- Start or end inside an Arabic recitation.\n- Depend on context from earlier in the lecture that is not included.\n\nTitle (Thai, max 70 chars): name the moment or lesson, not the editing process. Rationale (Thai, one sentence): why this passage works as a standalone clip.\n\nWrite titles and rationales in Thai.",
          promptPresetId: null,
          sessionGuide: "",
          clips: [],
          selectedClipId: null,
          subtitles: {},
          // Seed from Settings → 4 · Export so the render path reads one source of
          // truth (`project.export.*`) instead of a static default table.
          export: {
            resolution: editor.resolution,
            framing: editor.framing,
            useNvenc: editor.useNvenc,
            exportSrt: editor.exportSrt,
            filenameTemplate:
              mode === "subtitle-only"
                ? SUBTITLE_ONLY_FILENAME_TEMPLATE
                : editor.filenameTemplate,
            outputDir: null,
          },
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
          // The session captures the editorial settings it was created with.
          // After this, the global defaults never change this session again.
          config: seedProjectConfig(globalConfigSource()),
        };
        const recentProjects = upsertRecent(get().recentProjects, toRecentProject(project));
        set({
          project,
          autosavedAt: null,
          dirty: true,
          lastAutosaveError: null,
          lastProjectId: project.id,
          recentProjects,
          transcriptStatus: "none",
        });
        return project;
      },

      openProject: (project, options) => {
        if (get().project && get().dirty) get().autosave();
        // A task that finished while another session was visible left its result
        // in the journal; merging here is the only place those results land.
        const { project: merged, applied } = applyPendingResults(project);
        const recentProjects = upsertRecent(get().recentProjects, toRecentProject(merged));
        set({
          project: merged,
          autosavedAt: null,
          // Pending results are real work and must be written back to disk.
          dirty: applied > 0,
          lastAutosaveError: null,
          lastProjectId: merged.id,
          recentProjects,
          transcriptStatus:
            options?.transcriptStatus ?? (merged.transcript ? "attached" : "none"),
        });
        // A resumed session may point at a disconnected drive; surface that
        // immediately instead of waiting for a preview or render to fail.
        void get().refreshSourceStatus();
      },

      closeProject: () => {
        if (get().project && get().dirty) get().autosave();
        set({
          project: null,
          autosavedAt: null,
          dirty: false,
          lastAutosaveError: null,
          lastProjectId: null,
          sourceStatus: "unknown",
          transcriptStatus: "none",
        });
      },

      refreshSourceStatus: async () => {
        const project = get().project;
        const src = project?.sourcePath ? toMediaSrc(project.sourcePath) : null;
        if (!src) {
          set({ sourceStatus: "unknown" });
          return;
        }
        set({ sourceStatus: "checking" });
        const probe = await probeMediaSrc(src);
        // Ignore a probe that finished after the session/source changed.
        if (get().project?.sourcePath !== project?.sourcePath) return;
        set({ sourceStatus: probe.ok ? "ok" : probe.status === null ? "unknown" : "missing" });
      },

      relinkSource: ({ path, name, size }) => {
        set((state) => {
          if (!state.project) return {};
          return {
            project: touch(state.project, {
              sourcePath: path,
              sourceFileName: name,
              ...(size != null ? { sourceSize: size } : {}),
            }),
            dirty: true,
            sourceStatus: "ok",
          };
        });
        get().autosave();
      },

      updateProject: (patch) =>
        set((state) => {
          if (!state.project) return {};
          return { project: touch(state.project, patch), dirty: true };
        }),

      updateProjectConfig: (patch) =>
        set((state) => {
          const project = state.project;
          if (!project) return {};
          // A session saved before the snapshot existed adopts the current
          // globals once, then keeps its own copy from then on.
          const current = project.config ?? seedProjectConfig(globalConfigSource());
          return {
            project: touch(project, { config: { ...current, ...patch } }),
            dirty: true,
          };
        }),

      recordRender: (clipId, record) =>
        set((state) => {
          const project = state.project;
          if (!project) return {};
          return {
            project: touch(project, {
              renders: { ...(project.renders ?? {}), [clipId]: record },
            }),
            dirty: true,
          };
        }),

      recordProvenance: (provenance) =>
        set((state) => {
          const project = state.project;
          if (!project) return {};
          return {
            project: touch(project, {
              provenance: { ...(project.provenance ?? {}), ...provenance },
            }),
            dirty: true,
          };
        }),

      setProjectMode: (mode, options) =>
        set((state) => {
          const project = state.project;
          if (!project) return {};
          const currentMode: ProjectMode = project.mode ?? "lecture";
          if (currentMode === mode) return {};
          const editor = useSettingsStore.getState().editor;
          const nextExport: ProjectExportSettings = { ...project.export };

          if (mode === "subtitle-only") {
            if (
              nextExport.filenameTemplate === editor.filenameTemplate ||
              nextExport.filenameTemplate === DEFAULT_EXPORT_SETTINGS.filenameTemplate
            ) {
              nextExport.filenameTemplate = SUBTITLE_ONLY_FILENAME_TEMPLATE;
            }
            if (options?.autoMatchResolution !== false) {
              const detected = resolutionForDimensions(
                project.sourceWidth,
                project.sourceHeight,
              );
              if (detected) nextExport.resolution = detected;
            }

            const patch: Partial<ProjectData> = {
              mode: "subtitle-only",
              export: nextExport,
            };

            if (project.transcript) {
              const duration = effectiveTranscriptDuration(
                project.duration,
                project.transcript.segments,
              );
              const alreadySingleFull =
                project.clips.length === 1 &&
                project.clips[0].approved &&
                isFullVideoClip(project.clips[0], duration);
              if (alreadySingleFull) {
                if (options?.advanceToSubtitles || project.step === 2) {
                  patch.step = 3;
                }
              } else if (project.clips.length === 0 || options?.replaceClips) {
                const fullClip = buildFullVideoClip({
                  name: project.name,
                  sourceFileName: project.sourceFileName,
                  duration,
                });
                if (fullClip) {
                  patch.clips = [fullClip];
                  patch.selectedClipId = fullClip.id;
                  patch.subtitles = {};
                  patch.inserts = undefined;
                  if (options?.advanceToSubtitles || project.step === 2) {
                    patch.step = 3;
                  }
                } else {
                  patch.clips = [];
                  patch.selectedClipId = null;
                  patch.subtitles = {};
                  patch.inserts = undefined;
                  patch.step = 1;
                }
              }
            }

            const updated = touch(project, patch);
            return {
              project: updated,
              recentProjects: upsertRecent(
                state.recentProjects,
                toRecentProject(updated),
              ),
              dirty: true,
            };
          }

          if (nextExport.filenameTemplate === SUBTITLE_ONLY_FILENAME_TEMPLATE) {
            nextExport.filenameTemplate = editor.filenameTemplate;
          }
          const updated = touch(project, {
            mode: "lecture",
            export: nextExport,
          });
          return {
            project: updated,
            recentProjects: upsertRecent(
              state.recentProjects,
              toRecentProject(updated),
            ),
            dirty: true,
          };
        }),

      setStep: (step) =>
        set((state) => {
          if (!state.project) return {};
          return { project: touch(state.project, { step }), dirty: true };
        }),

      setTranscript: (transcriptId, transcript, duration) =>
        set((state) => {
          if (!state.project) return {};
          // A new transcript invalidates the old cue timing/text (including
          // Arabic recovery); Step 3 reseeds from the new one.
          return {
            project: touch(state.project, {
              transcriptId,
              transcript,
              duration,
              subtitles: {},
            }),
            dirty: true,
            transcriptStatus: "attached",
          };
        }),

      setClips: (clips) =>
        set((state) => {
          if (!state.project) return {};
          // Re-base cues & inserts for existing clips whose start moved (trim commits
          // and the Step-2 buffer re-apply arrive through here wholesale).
          const keepIds = new Set(clips.map((clip) => clip.id));
          let subtitles: Record<string, SubtitleCue[]> = { ...state.project.subtitles };
          let inserts = state.project.inserts ? { ...state.project.inserts } : undefined;
          let renders = state.project.renders ? { ...state.project.renders } : undefined;
          let view = state.project.view ? { ...state.project.view } : undefined;
          for (const prev of state.project.clips) {
            const next = clips.find((clip) => clip.id === prev.id);
            if (!next) {
              delete subtitles[prev.id];
              if (inserts) delete inserts[prev.id];
              if (renders) delete renders[prev.id];
              if (view) delete view[prev.id];
              continue;
            }
            subtitles = rebaseCuesForMovedClip(subtitles, prev, next);
            inserts = rebaseInsertsForClip(
              inserts,
              prev.id,
              prev.start - next.start,
              next.end - next.start,
            );
            subtitles = clampCuesToDuration(subtitles, prev.id, next.end - next.start);
            inserts = clampInsertsToDuration(inserts, prev.id, next.end - next.start);
          }
          for (const id of Object.keys(subtitles)) {
            if (!keepIds.has(id)) delete subtitles[id];
          }
          if (inserts) {
            for (const id of Object.keys(inserts)) {
              if (!keepIds.has(id)) delete inserts[id];
            }
          }
          if (renders) {
            for (const id of Object.keys(renders)) {
              if (!keepIds.has(id)) delete renders[id];
            }
          }
          if (view) {
            for (const id of Object.keys(view)) {
              if (!keepIds.has(id)) delete view[id];
            }
          }
          const selectedClipId = state.project.selectedClipId;
          return {
            project: touch(state.project, {
              clips,
              subtitles,
              ...(inserts !== undefined ? { inserts } : {}),
              ...(renders !== undefined ? { renders } : {}),
              ...(view !== undefined ? { view } : {}),
              selectedClipId: clips.some((clip) => clip.id === selectedClipId)
                ? selectedClipId
                : (clips[0]?.id ?? null),
            }),
            dirty: true,
          };
        }),

      addClips: (clips) =>
        set((state) => {
          if (!state.project) return {};
          const merged = [...state.project.clips, ...clips];
          return {
            project: touch(state.project, {
              clips: merged,
              selectedClipId: state.project.selectedClipId ?? merged[0]?.id ?? null,
            }),
            dirty: true,
          };
        }),

      updateClip: (id, patch) =>
        set((state) => {
          if (!state.project) return {};
          const prev = state.project.clips.find((clip) => clip.id === id);
          const clips = state.project.clips.map((clip) =>
            clip.id === id ? { ...clip, ...patch } : clip,
          );
          let subtitles = state.project.subtitles;
          let inserts = state.project.inserts;
          const nextClip = clips.find((clip) => clip.id === id);
          if (
            prev &&
            typeof patch.start === "number" &&
            Number.isFinite(patch.start) &&
            Math.abs(prev.start - patch.start) >= CUE_REBASE_EPSILON
          ) {
            subtitles = rebaseCuesForMovedClip(subtitles, prev, nextClip);
            if (nextClip) {
              inserts = rebaseInsertsForClip(
                inserts,
                id,
                prev.start - nextClip.start,
                nextClip.end - nextClip.start,
              );
            }
          }
          // Shortening the cut-out leaves cues/inserts hanging past the end:
          // drop/clamp them here so they never drift or fail render.
          if (
            prev &&
            nextClip &&
            prev.end - prev.start > nextClip.end - nextClip.start + CUE_REBASE_EPSILON
          ) {
            subtitles = clampCuesToDuration(
              subtitles,
              id,
              nextClip.end - nextClip.start,
            );
            inserts = clampInsertsToDuration(
              inserts,
              id,
              nextClip.end - nextClip.start,
            );
          }
          return {
            project: touch(state.project, {
              clips,
              subtitles,
              ...(inserts !== undefined ? { inserts } : {}),
            }),
            dirty: true,
          };
        }),

      approveClip: (id, approved) =>
        set((state) => {
          if (!state.project) return {};
          return {
            project: touch(state.project, {
              clips: state.project.clips.map((clip) =>
                clip.id === id ? { ...clip, approved } : clip,
              ),
            }),
            dirty: true,
          };
        }),

      removeClip: (id) =>
        set((state) => {
          if (!state.project) return {};
          const removed = state.project.clips.find((clip) => clip.id === id);
          const clips = state.project.clips.filter((clip) => clip.id !== id);
          const subtitles = { ...state.project.subtitles };
          delete subtitles[id];
          let inserts = state.project.inserts;
          if (inserts && Object.prototype.hasOwnProperty.call(inserts, id)) {
            inserts = { ...inserts };
            delete inserts[id];
          }
          let renders = state.project.renders;
          if (renders && Object.prototype.hasOwnProperty.call(renders, id)) {
            renders = { ...renders };
            delete renders[id];
          }
          let view = state.project.view;
          if (view && Object.prototype.hasOwnProperty.call(view, id)) {
            view = { ...view };
            delete view[id];
          }
          // A discarded clip is the strongest negative example a re-roll can
          // get, so it is kept (bounded) instead of vanishing without trace.
          const trashedClips = removed
            ? [...(state.project.trashedClips ?? []), removed].slice(-MAX_TRASHED_CLIPS)
            : state.project.trashedClips;
          return {
            project: touch(state.project, {
              clips,
              subtitles,
              ...(inserts !== undefined ? { inserts } : {}),
              ...(renders !== undefined ? { renders } : {}),
              ...(view !== undefined ? { view } : {}),
              ...(trashedClips ? { trashedClips } : {}),
              selectedClipId:
                state.project.selectedClipId === id
                  ? (clips[0]?.id ?? null)
                  : state.project.selectedClipId,
            }),
            dirty: true,
          };
        }),

      selectClip: (id) =>
        set((state) => {
          if (!state.project) return {};
          return { project: touch(state.project, { selectedClipId: id }), dirty: true };
        }),

      setSubtitles: (clipId, cues) =>
        set((state) => {
          if (!state.project) return {};
          return {
            project: touch(state.project, {
              subtitles: { ...state.project.subtitles, [clipId]: cues },
            }),
            dirty: true,
          };
        }),

      setSubtitlesBatch: (patch) =>
        set((state) => {
          if (!state.project || Object.keys(patch).length === 0) return {};
          return {
            project: touch(state.project, {
              subtitles: { ...state.project.subtitles, ...patch },
            }),
            dirty: true,
          };
        }),

      setInserts: (clipId, inserts) =>
        set((state) => {
          if (!state.project) return {};
          // In the desktop app the session owns its media, so a `blob:`/`data:`
          // URL is refused here rather than written into a session that could
          // never show the insert again (audit B1). The browser build has no
          // session folder, so a page-scoped URL is all it can offer.
          const usable = isDesktopRuntime()
            ? inserts.filter((insert) => !/^(blob:|data:)/i.test(insert.path.trim()))
            : inserts;
          return {
            project: touch(state.project, {
              inserts: { ...(state.project.inserts ?? {}), [clipId]: usable },
            }),
            dirty: true,
          };
        }),

      setBasePrompt: (basePrompt) =>
        set((state) => {
          if (!state.project) return {};
          return { project: touch(state.project, { basePrompt }), dirty: true };
        }),

      setPromptPreset: (promptPresetId) =>
        set((state) => {
          if (!state.project) return {};
          return { project: touch(state.project, { promptPresetId }), dirty: true };
        }),

      setSessionGuide: (sessionGuide) =>
        set((state) => {
          if (!state.project) return {};
          return { project: touch(state.project, { sessionGuide }), dirty: true };
        }),

      updateExportSettings: (patch) => {
        // Per-session edits never rewrite the global defaults (that reverse leak
        // made a change in one session show up in the next). Globals change only
        // in Settings.
        const normalized =
          patch.outputDir !== undefined
            ? { ...patch, outputDir: normalizeOutputDir(patch.outputDir) }
            : patch;
        set((state) => {
          if (!state.project) return {};
          return {
            project: touch(state.project, {
              export: { ...state.project.export, ...normalized },
            }),
            dirty: true,
          };
        });
      },

      applyExportDefaults: (patch) =>
        set((state) => {
          if (!state.project) return {};
          return {
            project: touch(state.project, { export: { ...state.project.export, ...patch } }),
            dirty: true,
          };
        }),

      applyTaskResult: (projectId, payload) =>
        set((state) => {
          if (!state.project || state.project.id !== projectId) return {};
          const next = mergeTaskResult(state.project, payload);
          if (next === state.project) return {};
          return {
            project: touch(state.project, next),
            dirty: true,
            ...(payload.kind === "transcribe" ? { transcriptStatus: "attached" as const } : {}),
          };
        }),

      autosave: () => {
        const { project, dirty } = get();
        if (!project) return false;
        if (isDesktopRuntime()) {
          // Queue the snapshot and clear `dirty` so `"unchanged"` writes do not
          // leave `dirty` stuck true forever; `queue.pending()` keeps the close
          // guard active until disk settles, and `"failed"` restores `dirty: true`.
          projectStorage.enqueue(project);
          if (dirty) {
            set({
              dirty: false,
              lastAutosaveError: null,
              recentProjects: upsertRecent(get().recentProjects, toRecentProject(project)),
            });
          }
          return true;
        }
        const saved = writeAutosave(project);
        if (!saved) {
          set({ lastAutosaveError: "Local journal write failed." });
          return false;
        }
        const savedAt = Date.now();
        // A redundant save (nothing changed since the last one — e.g. the
        // debounced timer firing right after a session was opened) must not
        // refresh the recent entry's save time: an untouched session reopened
        // from yesterday would otherwise read "just now" in the sidebar.
        if (!dirty) {
          set({ autosavedAt: savedAt, lastAutosaveError: null });
          return true;
        }
        const previousRecent = get().recentProjects;
        const recentProjects = upsertRecent(
          previousRecent,
          toRecentProject({ ...project, updatedAt: savedAt }),
        );
        set({
          autosavedAt: savedAt,
          dirty: false,
          lastAutosaveError: null,
          recentProjects,
        });
        return true;
      },

      resumeRecent: async (projectId) => {
        const switchSeq = ++sessionSwitchSeq;
        if (get().project && get().dirty) get().autosave();
        try {
          if (isDesktopRuntime()) {
            // The session folder is the source of truth, read after any queued
            // save of this session has landed.
            const disk = await projectStorage.loadWithStatus(projectId);
            if (switchSeq !== sessionSwitchSeq) return false;
            if (disk) {
              get().openProject(disk.project, { transcriptStatus: disk.transcriptStatus });
              set({ autosavedAt: disk.project.updatedAt });
              return true;
            }
            // Fallback for a journal entry that migration could not copy (and
            // for the Playwright harness, which fakes the desktop runtime over
            // an empty filesystem). The next save writes it to the session folder.
            const legacy = readAutosave(projectId);
            if (!legacy || switchSeq !== sessionSwitchSeq) return false;
            get().openProject(legacy, {
              transcriptStatus: legacy.transcript ? "attached" : "none",
            });
            set({ autosavedAt: legacy.updatedAt });
            return true;
          }
          const local = readAutosave(projectId);
          if (!local || switchSeq !== sessionSwitchSeq) return false;
          get().openProject(local, {
            transcriptStatus: local.transcript ? "attached" : "none",
          });
          set({ autosavedAt: local.updatedAt });
          return true;
        } catch {
          return false;
        }
      },

      removeRecent: (projectId) => {
        const recent = get().recentProjects.find((item) => item.id === projectId);
        // Drop the journal entry in both modes, so the resume fallback can never
        // resurrect a session the user deleted. Desktop recovery is the trash.
        deleteAutosave(projectId);
        if (isDesktopRuntime()) {
          // Moved to trash (kept 30 days), never deleted outright.
          void projectStorage.trash(projectId, recent?.name ?? projectId).catch((error) => {
            toast.error("Could not move session to trash", {
              description: error instanceof Error ? error.message : String(error),
            });
          });
        }
        set((state) => {
          const recentProjects = state.recentProjects.filter((item) => item.id !== projectId);
          if (state.project?.id === projectId) {
            return {
              recentProjects,
              project: null,
              autosavedAt: null,
              dirty: false,
              lastProjectId: null,
              transcriptStatus: "none",
            };
          }
          const lastProjectId =
            state.lastProjectId === projectId ? null : state.lastProjectId;
          return { recentProjects, lastProjectId };
        });
      },

      flushPendingSaves: async (timeoutMs) => {
        get().autosave();
        return projectStorage.flush(timeoutMs);
      },

      setClipView: (clipId, view) =>
        set((state) => {
          const project = state.project;
          if (!project) return {};
          const current = project.view?.[clipId] ?? {};
          const next = { ...current, ...view };
          // An unchanged view is not written at all.
          if (
            current.playhead === next.playhead &&
            current.activeCueId === next.activeCueId
          ) {
            return {};
          }
          return {
            project: {
              ...project,
              view: { ...(project.view ?? {}), [clipId]: next },
            },
          };
        }),

      mergeBootRecents: (list) =>
        set((state) => {
          // Union, not replacement: the disk index wins for sessions it knows,
          // but a session the boot could not see (a failed migration, or the E2E
          // harness faking the runtime) must not vanish from the sidebar.
          const byId = new Map(state.recentProjects.map((item) => [item.id, item]));
          for (const entry of list) byId.set(entry.id, entry);
          const openId = state.project?.id ?? null;
          const open = openId ? state.recentProjects.find((item) => item.id === openId) : undefined;
          const indexed = openId ? byId.get(openId) : undefined;
          if (open && (!indexed || open.updatedAt >= indexed.updatedAt)) byId.set(open.id, open);
          return {
            recentProjects: [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt),
          };
        }),

      markSaved: () => set({ dirty: false, autosavedAt: Date.now() }),

      renameSession: (projectId, name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        const state = get();
        // The open session renames through the normal (autosaving) path…
        if (state.project?.id === projectId) {
          const current = state.project;
          const singleClipMatchesName =
            isSubtitleOnlyProject(current) &&
            current.clips.length === 1 &&
            current.clips[0].title === current.name;
          state.updateProject({
            name: trimmed,
            ...(singleClipMatchesName
              ? { clips: [{ ...current.clips[0], title: trimmed }] }
              : {}),
          });
        } else if (isDesktopRuntime()) {
          // A closed session must also persist its rename to disk, otherwise it
          // reverts on next restart or open.
          projectStorage.mergeInto(projectId, (stored) => {
            if (stored.name === trimmed) return stored;
            const singleClipMatchesName =
              isSubtitleOnlyProject(stored) &&
              stored.clips.length === 1 &&
              stored.clips[0].title === stored.name;
            return {
              ...stored,
              name: trimmed,
              ...(singleClipMatchesName
                ? { clips: [{ ...stored.clips[0], title: trimmed }] }
                : {}),
            };
          });
        } else {
          // A closed session must persist its rename too, otherwise it reverts
          // on the next restart or open.
          const stored = readAutosave(projectId);
          if (stored && stored.name !== trimmed) {
            const singleClipMatchesName =
              isSubtitleOnlyProject(stored) &&
              stored.clips.length === 1 &&
              stored.clips[0].title === stored.name;
            writeAutosave({
              ...stored,
              name: trimmed,
              ...(singleClipMatchesName
                ? { clips: [{ ...stored.clips[0], title: trimmed }] }
                : {}),
            });
          }
        }
        // …and the sidebar list is updated immediately either way (the debounced
        // auto-save would otherwise leave the row stale for up to an interval).
        set((s) => ({
          recentProjects: s.recentProjects.map((item) =>
            item.id === projectId ? { ...item, name: trimmed } : item,
          ),
        }));
      },
    }),
    {
      name: "tafseer.projects.v1",
      version: 2,
      partialize: (state) => ({
        recentProjects: state.recentProjects,
        lastProjectId: state.lastProjectId,
      }),
      // A version bump used to make zustand discard the whole payload (losing
      // Recent Lectures). Revalidate it instead so old v1 data survives.
      migrate: (persisted) => {
        const incoming = persisted as { recentProjects?: unknown } | undefined;
        return { recentProjects: normalizeRecentProjects(incoming?.recentProjects) };
      },
      merge: (persisted, current) => {
        const incoming = persisted as {
          recentProjects?: unknown;
          lastProjectId?: unknown;
        } | undefined;
        const lastProjectId =
          typeof incoming?.lastProjectId === "string" ? incoming.lastProjectId : null;
        return {
          ...current,
          lastProjectId,
          recentProjects: Array.isArray(incoming?.recentProjects)
            ? normalizeRecentProjects(incoming.recentProjects)
            : current.recentProjects,
        };
      },
    },
  ),
);

let sessionSwitchSeq = 0;

/**
 * Debounced `.tafseer` auto-save with a max-wait: only fires when `dirty` is
 * true, waits ~800 ms after the last edit, and flushes once `interval` has
 * elapsed since the previous save. The interval comes from Settings -> Storage
 * (0 disables auto-save).
 */
export function startProjectAutosave(): () => void {
  const TRAILING_DEBOUNCE_MS = 800;
  let timer: number | undefined;
  let lastProject = useProjectStore.getState().project;
  let lastDirtyFlag = useProjectStore.getState().dirty;
  let lastInterval = useSettingsStore.getState().storage.autosaveIntervalMs;

  const schedule = () => {
    window.clearTimeout(timer);
    const { project, dirty, autosavedAt } = useProjectStore.getState();
    if (!project || !dirty) return;
    const interval = useSettingsStore.getState().storage.autosaveIntervalMs;
    if (!interval || interval <= 0) return;
    const sinceLast = autosavedAt ? Date.now() - autosavedAt : interval;
    const maxWait = Math.max(0, interval - sinceLast);
    const wait = Math.min(TRAILING_DEBOUNCE_MS, maxWait);
    timer = window.setTimeout(() => {
      if (useProjectStore.getState().dirty) {
        useProjectStore.getState().autosave();
      }
    }, wait);
  };

  const unsubscribeProject = useProjectStore.subscribe((state) => {
    if (state.project === lastProject && state.dirty === lastDirtyFlag) return;
    lastProject = state.project;
    lastDirtyFlag = state.dirty;
    if (state.project && state.dirty) schedule();
    else window.clearTimeout(timer);
  });

  const unsubscribeSettings = useSettingsStore.subscribe((state) => {
    if (state.storage.autosaveIntervalMs === lastInterval) return;
    lastInterval = state.storage.autosaveIntervalMs;
    schedule();
  });

  // Unsaved edits are pending work too: without this, closing right after an
  // edit (before the debounce fires) would skip the quit flush and lose it.
  let lastDirty = useProjectStore.getState().dirty;
  const unsubscribeDirty = useProjectStore.subscribe((state) => {
    if (state.dirty === lastDirty) return;
    lastDirty = state.dirty;
    if (isDesktopRuntime()) projectStorage.setUnsaved(state.dirty);
  });

  const flush = () => {
    if (useProjectStore.getState().dirty) {
      useProjectStore.getState().autosave();
    }
  };
  window.addEventListener("beforeunload", flush);

  const unsubscribeStorage = projectStorage.subscribe((event) => {
    const state = useProjectStore.getState();
    const current = state.project;
    if (event.type === "saved") {
      const updatedRecents = upsertRecent(state.recentProjects, toRecentProject(event.project));
      if (current?.id === event.projectId) {
        const unchanged = current === event.project || current.updatedAt === event.project.updatedAt;
        useProjectStore.setState({
          autosavedAt: event.savedAt,
          lastAutosaveError: null,
          recentProjects: updatedRecents,
          ...(unchanged ? { dirty: false } : {}),
        });
      } else {
        useProjectStore.setState({ recentProjects: updatedRecents });
      }
    } else if (event.type === "failed") {
      if (current?.id === event.projectId) {
        useProjectStore.setState({
          dirty: true,
          lastAutosaveError: `Could not save to disk: ${event.message}`,
        });
      } else {
        toast.error("Could not save background session update", {
          description: event.message,
        });
      }
    }
  });

  if (isDesktopRuntime()) {
    void projectStorage
      .boot(useSettingsStore.getState().storage.projectFolder)
      .then((recents) => {
        useProjectStore.getState().mergeBootRecents(recents);
        const report = projectStorage.migrationReport();
        if (report && report.failed.length > 0) {
          // The originals are untouched and the migration retries next launch;
          // say so instead of pretending everything moved.
          toast.warning(
            report.failed.length === 1
              ? "One older lecture could not be moved into the new save format."
              : `${report.failed.length} older lectures could not be moved into the new save format.`,
            {
              description:
                "They are still saved where they were and will be retried next time you open the app.",
            },
          );
        }
      })
      .catch(() => {
        /* The list is rebuilt from the session folders on the next launch. */
      });
  }

  return () => {
    window.clearTimeout(timer);
    unsubscribeProject();
    unsubscribeSettings();
    unsubscribeDirty();
    unsubscribeStorage();
    window.removeEventListener("beforeunload", flush);
  };
}
