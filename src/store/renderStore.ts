/**
 * Batch-render job state and SSE orchestration, lifted out of Step 4.
 *
 * The wizard unmounts each step when the editor navigates, so component-local
 * job state used to abort a running batch and lose its progress. Keeping the
 * job here means switching steps (or closing the project view) never touches the
 * `/render-batch` stream; `Step4Export` is now a pure view over this store.
 */

import { create } from "zustand";
import { toast } from "sonner";

import {
  streamRenderBatch,
  type RenderCue,
  type RenderEvent,
  type RenderInsert,
} from "@/lib/api";
import { defaultOutputDirectory, normalizeOutputDir } from "@/lib/filenameTemplate";
import { formatClock } from "@/lib/format";
import type { MediaInsert, SubtitleCue } from "@/lib/projectTypes";
import { buildCuesFromTranscript } from "@/lib/subtitleCues";
import { assStyleToSpec, resolveAssStyles } from "@/lib/subtitleStyles";
import { wrapArabicText, wrapSubtitleText } from "@/lib/subtitleWrap";
import { useProjectStore } from "./projectStore";
import { projectStorage } from "@/lib/projectStorage";
import { resolveInsertPath } from "@/lib/sessionAssets";
import type { RenderRecord } from "@/lib/projectTypes";
import { resolveSessionConfig } from "@/lib/projectConfig";
import { useSettingsStore } from "./settingsStore";

export type ClipStatus = "queued" | "rendering" | "done" | "error" | "cancelled";

export interface ClipJob {
  index: number;
  /**
   * Project clip this job entry renders. The queue can be a subset of the
   * approved clips, so views match rows by id, not by queue position.
   */
  clipId: string;
  title: string;
  status: ClipStatus;
  progress: number;
  encoder: string | null;
  outputPath: string | null;
  srtPath: string | null;
  detail: string | null;
}

export interface RenderJobState {
  /** Project that started the batch; the view only shows matching jobs. */
  projectId: string | null;
  status: "idle" | "running" | "done" | "error";
  overall: number;
  elapsed: number;
  rendered: number;
  failed: number;
  encoder: string | null;
  outputDir: string | null;
  clips: ClipJob[];
  message: string | null;
}

export const IDLE_RENDER_JOB: RenderJobState = {
  projectId: null,
  status: "idle",
  overall: 0,
  elapsed: 0,
  rendered: 0,
  failed: 0,
  encoder: null,
  outputDir: null,
  clips: [],
  message: null,
};

/**
 * Shown when the SSE stream closes without the sidecar's terminal `done` event
 * (backend crash, dropped connection, truncated response). The batch state is
 * unknown, so the UI must leave the "running" state instead of hanging.
 */
const STREAM_INTERRUPTED_MESSAGE =
  "The render stopped before it finished. Render the batch again; if it keeps happening, copy diagnostics from Settings → Engine & diagnostics.";
const STREAM_INTERRUPTED_CLIP_DETAIL =
  "The render stream closed before this clip reported completion.";

function toRenderCues(
  cues: SubtitleCue[],
  maxCharsPerLine: number,
  arabicMaxCharsPerLine: number,
): { cues: RenderCue[]; skipped: number } {
  const valid: RenderCue[] = [];
  let skipped = 0;
  for (const cue of cues) {
    const start = Number(cue.start);
    const end = Number(cue.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      skipped += 1;
      continue;
    }
    valid.push({
      start: Math.max(0, start),
      end,
      // The `.ass` writer uses `WrapStyle: 2` (breaks only on `\N`), so both
      // languages must arrive pre-wrapped or a long verse runs off the frame.
      arabic: wrapArabicText(cue.arabic ?? "", arabicMaxCharsPerLine),
      // Guarantee wrapped output at the boundary: even if a line was typed
      // past the wrap width and the editor never committed it (blur/split),
      // the burned `.ass` and the preview still agree. Idempotent.
      thai: wrapSubtitleText(cue.thai ?? "", maxCharsPerLine),
    });
  }
  return { cues: valid, skipped };
}

/**
 * Record the actual output folder used by the sidecar once per batch so the
 * next export goes to the same folder without fighting edits in Step 4.
 */
function recordOutputDir(projectId: string, dir: string | null | undefined): void {
  const normalized = normalizeOutputDir(dir);
  if (!normalized) return;
  const store = useProjectStore.getState();
  if (store.project?.id === projectId) {
    if (store.project.export.outputDir !== normalized) {
      store.updateExportSettings({ outputDir: normalized });
    }
    return;
  }
  void projectStorage.mergeInto(projectId, (state) => {
    if (state.export.outputDir === normalized) return state;
    return { ...state, export: { ...state.export, outputDir: normalized } };
  });
}

/**
 * Record what a render produced for one clip.
 *
 * The history belongs to the session, so it is written into the session's
 * gate. For the open session that is a store update; for a session that was
 * closed while the batch ran, it is a merge into that session's file.
 */
function recordClipRender(
  projectId: string,
  clipId: string,
  record: RenderRecord,
): void {
  if (!clipId) return;
  const store = useProjectStore.getState();
  if (store.project?.id === projectId) {
    store.recordRender(clipId, record);
    return;
  }
  // The session is not open: merge the result into its stored state.
  void projectStorage.mergeInto(projectId, (state) => {
    if (!state.clips.some((clip) => clip.id === clipId)) return state;
    return {
      ...state,
      renders: { ...(state.renders ?? {}), [clipId]: record },
    };
  });
}

async function toRenderInserts(
  inserts: MediaInsert[],
  clipDuration: number,
  sessionId: string | null,
): Promise<RenderInsert[]> {
  const valid: RenderInsert[] = [];
  const limit = Math.max(0, clipDuration);
  for (const item of inserts) {
    if (!item.path?.trim()) continue;
    const start = Math.max(0, Number(item.start));
    const end = Math.min(limit, Number(item.end));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 0.05) {
      continue;
    }
    // The sidecar reads the file from disk, so a session-owned asset is handed
    // over as an absolute path (the sidecar contract is unchanged).
    const absolute = await resolveInsertPath(sessionId, item.path);
    if (!absolute) continue;
    valid.push({
      path: absolute,
      kind: item.kind,
      start,
      end,
      source_start: Math.max(0, Number(item.sourceStart) || 0),
      x: item.rect.x,
      y: item.rect.y,
      width: item.rect.width,
      height: item.rect.height,
      fit: item.fit,
      muted: item.muted !== false,
      fade: Math.max(0, Number(item.fade) || 0),
    });
  }
  return valid;
}

/** The in-flight stream; module-level so it survives step unmounts. */
let activeAbort: AbortController | null = null;
/** Incremented per batch/cancel so stale async callbacks can't touch new state. */
let activeRunId = 0;
/** Last fallback toast key in the current batch; dedupes repeated warnings. */
let fallbackToastKeyRef: string | null = null;

interface RenderState {
  job: RenderJobState;
  /** Validate the project and start a `/render-batch` stream (no-op guards toast). */
  startRender: () => Promise<void>;
  /** Abort the active stream; the batch stops inside the sidecar. */
  cancelRender: () => void;
}

export const useRenderStore = create<RenderState>()((set, get) => ({
  job: IDLE_RENDER_JOB,

  startRender: async () => {
    const current = useProjectStore.getState().project;
    if (!current) return;

    const activeJob = get().job;
    if (activeJob.status === "running" && activeJob.projectId && activeJob.projectId !== current.id) {
      toast.error("Another session is rendering", {
        description: "Wait for it to finish or cancel it from Running tasks before starting a new batch.",
      });
      return;
    }

    const allApproved = current.clips.filter((clip) => clip.approved);
    if (allApproved.length === 0) {
      toast.error("No approved clips", {
        description: "Approve at least one clip in Step 2 before exporting.",
      });
      return;
    }

    // The queue selection is per-session (additive export field): absent/null
    // means every approved clip; an explicit list renders only those clips,
    // renumbered by their position in the submitted batch. Stale ids (clips
    // re-discovered or unapproved since) are pruned here.
    const selection = current.export.selectedClipIds;
    const approvedClips = selection
      ? allApproved.filter((clip) => selection.includes(clip.id))
      : allApproved;
    if (approvedClips.length === 0) {
      toast.error("No clips selected", {
        description: "Select at least one clip in the export queue before rendering.",
      });
      return;
    }

    if (!current.sourcePath && !current.transcriptId) {
      toast.error("Lecture path missing", {
        description: "The source video or a stored transcript is needed. Re-add the lecture on Step 1.",
      });
      return;
    }

    // The session's own settings decide the burn-in, not the global defaults:
    // a lecture rendered tomorrow must look like it did when it was edited.
    const config = resolveSessionConfig(current, useSettingsStore.getState());
    const resolved = resolveAssStyles(
      current.export.resolution,
      {
        font: config.arabic.fontFamily,
        size: config.arabic.fontSize,
        primaryColor: config.arabic.color,
        outline: config.arabic.outlineWidth,
        outlineColor: config.arabic.outlineColor,
        boxOpacity: config.arabic.boxOpacity,
        bold: config.arabic.bold,
        lineHeightPad: config.arabic.lineHeightPad,
        verticalOffset: config.arabic.verticalOffset,
      },
      {
        font: config.thai.fontFamily,
        size: config.thai.fontSize,
        primaryColor: config.thai.color,
        outline: config.thai.outlineWidth,
        outlineColor: config.thai.outlineColor,
        boxOpacity: config.thai.boxOpacity,
        bold: config.thai.bold,
        lineHeightPad: 1.2,
        verticalOffset: config.thai.verticalOffset,
      },
    );

    let skippedCues = 0;
    const maxCharsPerLine = config.maxCharsPerLine;
    // Arabic is set at its own size, so its wrap width is the Thai width scaled
    // by the size ratio — the same derivation Step 3 uses for the preview.
    const arabicMaxCharsPerLine = Math.max(
      16,
      Math.round(
        maxCharsPerLine * (config.thai.fontSize / Math.max(1, config.arabic.fontSize)),
      ),
    );
    const transcriptSegments = current.transcript?.segments ?? [];
    /** Cues seeded for clips the editor never opened in Step 3. */
    const seededTracks: Record<string, SubtitleCue[]> = {};
    const renderClips = await Promise.all(approvedClips.map(async (clip) => {
      // Skipped clips intentionally render with zero burned-in subtitles and
      // never auto-seed from the transcript, while keeping saved cues on disk.
      let cues: RenderCue[] = [];
      if (!clip.skipSubtitles) {
        // Seed clips that were never opened in Step 3 so exported videos never
        // lose subtitles just because the editor skipped inspecting a clip.
        const hasTrack = Object.prototype.hasOwnProperty.call(current.subtitles, clip.id);
        const rawCues = hasTrack
          ? (current.subtitles[clip.id] ?? [])
          : transcriptSegments.length > 0
            ? buildCuesFromTranscript(transcriptSegments, {
                clipStart: clip.start,
                clipEnd: clip.end,
                maxCharsPerLine,
                maxLines: config.subtitleMaxLines,
                arabicMaxCharsPerLine,
              })
            : [];
        const converted = toRenderCues(
          rawCues,
          maxCharsPerLine,
          arabicMaxCharsPerLine,
        );
        cues = converted.cues;
        skippedCues += converted.skipped;
        // The seeded cues are stored unwrapped: the wrapping is a render-time
        // concern, so the session keeps the same cues the editor would see.
        if (!hasTrack && rawCues.length > 0) seededTracks[clip.id] = rawCues;
      }
      const rawInserts = current.inserts?.[clip.id] ?? [];
      const renderInserts = await toRenderInserts(rawInserts, clip.end - clip.start, current.id);
      return {
        start: clip.start,
        end: clip.end,
        title: clip.title,
        subtitles: cues,
        ...(renderInserts.length > 0 ? { inserts: renderInserts } : {}),
      };
    }));

    // The seeded cues are written back through the store if this session is
    // still open (or merged onto disk otherwise), so exported subtitles stay
    // persisted instead of rebuilding on every render (audit B7).
    if (Object.keys(seededTracks).length > 0) {
      const storeNow = useProjectStore.getState();
      if (storeNow.project?.id === current.id) {
        storeNow.setSubtitlesBatch(seededTracks);
      } else {
        projectStorage.mergeInto(current.id, (state) => ({
          ...state,
          subtitles: { ...state.subtitles, ...seededTracks },
        }));
      }
    }

    const outputDir =
      current.export.outputDir?.trim() || defaultOutputDirectory(current.sourcePath);

    const runId = ++activeRunId;
    fallbackToastKeyRef = null;
    const controller = new AbortController();
    activeAbort?.abort();
    activeAbort = controller;

    set({
      job: {
        projectId: current.id,
        status: "running",
        overall: 0,
        elapsed: 0,
        rendered: 0,
        failed: 0,
        encoder: null,
        outputDir,
        message: null,
        clips: approvedClips.map((clip, index) => ({
          index,
          clipId: clip.id,
          title: clip.title,
          status: "queued",
          progress: 0,
          encoder: null,
          outputPath: null,
          srtPath: null,
          detail: null,
        })),
      },
    });

    if (skippedCues > 0) {
      toast.warning("Some cues were skipped", {
        description: `${skippedCues} cue(s) have an invalid time range and were not burned in.`,
      });
    }

    const handleEvent = (event: RenderEvent) => {
      if (runId !== activeRunId) return;

      if (event.event === "start") {
        recordOutputDir(current.id, event.outputDir);
        set((state) => ({
          job: {
            ...state.job,
            outputDir: event.outputDir ?? state.job.outputDir,
            clips: state.job.clips.map((clip) => {
              const plan = event.clips?.find((item) => item.index === clip.index);
              return plan
                ? { ...clip, outputPath: plan.outputPath, srtPath: plan.srtPath }
                : clip;
            }),
          },
        }));
        return;
      }

      if (event.event === "fallback") {
        set((state) => ({
          job: {
            ...state.job,
            encoder: event.encoder ?? state.job.encoder,
            message:
              event.reason ?? "GPU rendering failed — switching to CPU rendering.",
          },
        }));
        // One toast per distinct fallback cause per batch: on a CPU-only
        // machine every clip would otherwise repeat the same warning.
        const toastKey = `${event.failedEncoder ?? "hardware encoder"}:${event.reason ?? ""}`;
        if (fallbackToastKeyRef !== toastKey) {
          fallbackToastKeyRef = toastKey;
          toast.warning("GPU rendering unavailable", {
            description: "Switching to CPU rendering for this batch.",
          });
        }
        return;
      }

      if (event.event === "progress") {
        const index = event.clipIndex ?? 0;
        set((state) => ({
          job: {
            ...state.job,
            // Older sidecars may omit fields; keep the previous values instead
            // of collapsing progress to 0/undefined.
            overall: event.progress ?? state.job.overall,
            elapsed: event.elapsed ?? state.job.elapsed,
            encoder: event.encoder ?? state.job.encoder,
            clips: state.job.clips.map((clip) =>
              clip.index === index
                ? {
                    ...clip,
                    status: "rendering",
                    progress: event.clipProgress ?? clip.progress,
                    encoder: event.encoder ?? clip.encoder,
                  }
                : clip,
            ),
          },
        }));
        return;
      }

      if (event.event === "clip_done") {
        const index = event.clipIndex ?? 0;
        set((state) => {
          const clips = state.job.clips.map((clip): ClipJob =>
            clip.index === index
              ? {
                  ...clip,
                  status: "done",
                  progress: 1,
                  encoder: event.encoder ?? null,
                  outputPath: event.outputPath ?? null,
                  srtPath: event.srtPath ?? null,
                }
              : clip,
          );
          return {
            job: {
              ...state.job,
              overall: event.progress ?? state.job.overall,
              elapsed: event.elapsed ?? state.job.elapsed,
              clips,
              // Derived from the updated list: a `+ 1` double-counted because
              // the clip had already been marked before counting.
              rendered: clips.filter((clip) => clip.status === "done").length,
            },
          };
        });
        recordClipRender(current.id, approvedClips[index]?.id ?? "", {
          status: "done",
          renderedAt: Date.now(),
          outputPath: event.outputPath ?? null,
          srtPath: event.srtPath ?? null,
          encoder: event.encoder ?? null,
          detail: null,
        });
        return;
      }

      if (event.event === "clip_error") {
        const index = event.clipIndex ?? 0;
        set((state) => {
          const clips = state.job.clips.map((clip): ClipJob =>
            clip.index === index
              ? { ...clip, status: "error", detail: event.detail ?? "Unknown rendering error" }
              : clip,
          );
          return {
            job: {
              ...state.job,
              clips,
              failed: clips.filter((clip) => clip.status === "error").length,
            },
          };
        });
        recordClipRender(current.id, approvedClips[index]?.id ?? "", {
          status: "error",
          renderedAt: Date.now(),
          outputPath: null,
          srtPath: null,
          encoder: null,
          detail: event.detail ?? "Unknown rendering error",
        });
        toast.error("Clip failed to render", {
          description: event.detail ?? "Unknown rendering error",
        });
        return;
      }

      if (event.event === "done") {
        recordOutputDir(current.id, event.outputDir);
        const failed = event.failedClips ?? useRenderStore.getState().job.failed;
        set((state) => ({
          job: {
            ...state.job,
            status: failed ? "error" : "done",
            overall: 1,
            elapsed: event.elapsed ?? state.job.elapsed,
            rendered: event.renderedClips ?? state.job.rendered,
            failed,
            outputDir: event.outputDir ?? state.job.outputDir,
          },
        }));
        // A batch with failures is an error outcome, not a success: the footer
        // already shows the failed count, the toast must agree with it.
        if (failed > 0) {
          toast.error("Batch finished with errors", {
            description: `${event.renderedClips ?? 0} clip(s) rendered, ${failed} failed.`,
          });
        } else {
          toast.success("Batch rendered", {
            description: `${event.renderedClips ?? 0} clip(s) in ${formatClock(
              event.elapsed ?? 0,
            )}.`,
          });
        }
      }
    };

    const anySubtitled = approvedClips.some((clip) => !clip.skipSubtitles);

    void (async () => {
      try {
        const stream = await streamRenderBatch(
          {
            project_name: current.name,
            source_path: current.sourcePath,
            transcript_id: current.transcriptId,
            clips: renderClips,
            resolution: current.export.resolution,
            framing:
              current.export.resolution === "1080x1920"
                ? current.export.framing
                : "center-crop",
            use_nvenc: current.export.useNvenc,
            export_srt: anySubtitled ? current.export.exportSrt : false,
            output_dir: current.export.outputDir?.trim() ? current.export.outputDir : null,
            filename_template: current.export.filenameTemplate,
            subtitle_timebase: "clip",
            styles: {
              arabic: assStyleToSpec(resolved.arabic),
              thai: assStyleToSpec(resolved.thai),
            },
          },
          handleEvent,
          controller.signal,
        );
        if (runId !== activeRunId) return;
        // A user abort is a silent cancellation: `cancelRender` already reset
        // the UI, and the reader normally rejects rather than resolving.
        if (controller.signal.aborted) return;
        if (!stream.completed) {
          set((state) => {
            const clips = state.job.clips.map((clip): ClipJob =>
              clip.status === "rendering" || clip.status === "queued"
                ? { ...clip, status: "error", detail: STREAM_INTERRUPTED_CLIP_DETAIL }
                : clip,
            );
            return {
              job: {
                ...state.job,
                status: "error",
                message: STREAM_INTERRUPTED_MESSAGE,
                clips,
                rendered: clips.filter((clip) => clip.status === "done").length,
                failed: clips.filter((clip) => clip.status === "error").length,
              },
            };
          });
          toast.error("Render interrupted", { description: STREAM_INTERRUPTED_MESSAGE });
        }
      } catch (error) {
        if (runId !== activeRunId) return;
        if (controller.signal.aborted) {
          set((state) => ({ job: { ...state.job, status: "idle" } }));
          toast("Render cancelled");
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        set((state) => {
          const clips = state.job.clips.map((clip): ClipJob =>
            clip.status === "rendering" || clip.status === "queued"
              ? { ...clip, status: "error", detail: message }
              : clip,
          );
          return {
            job: {
              ...state.job,
              status: "error",
              message,
              clips,
              rendered: clips.filter((clip) => clip.status === "done").length,
              failed: clips.filter((clip) => clip.status === "error").length,
            },
          };
        });
        toast.error("Render failed", { description: message });
      } finally {
        if (activeAbort === controller) activeAbort = null;
      }
    })();
  },

  cancelRender: () => {
    // Invalidate in-flight callbacks first so the abort below cannot clobber
    // the reset state or double-toast "Render cancelled".
    activeRunId += 1;
    activeAbort?.abort();
    activeAbort = null;
    set((state) => ({
      job: {
        ...state.job,
        status: "idle",
        message: "Render cancelled.",
        // Frozen "Encoding"/"Queued" badges would hang forever; mark the
        // unfinished rows explicitly. Finished clips keep their "Rendered".
        clips: state.job.clips.map((clip) =>
          clip.status === "rendering" || clip.status === "queued"
            ? { ...clip, status: "cancelled", progress: 0 }
            : clip,
        ),
      },
    }));
    toast("Render cancelled");
  },
}));
