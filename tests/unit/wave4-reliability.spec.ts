import { expect, test } from "@playwright/test";

import {
  applySidecarShellStatus,
  getSidecarShellStatus,
  resetSidecarShellStatusForTests,
  type SidecarShellStatus,
} from "../../src/lib/sidecar";
import { createSessionWriteQueue } from "../../src/lib/sessionWriteQueue";
import { streamRenderBatch, type RenderEvent } from "../../src/lib/api";
import { defaultProjectConfig } from "../../src/lib/projectConfig";
import { DEFAULT_EXPORT_SETTINGS, type ProjectData } from "../../src/lib/projectTypes";
import { startProjectAutosave, useProjectStore } from "../../src/store/projectStore";
import { useSettingsStore } from "../../src/store/settingsStore";

function makeSnapshot(
  generation: number,
  phase: SidecarShellStatus["phase"],
  url: string | null = null,
): SidecarShellStatus {
  return {
    phase,
    url,
    port: url ? 51234 : null,
    generation,
    executable: null,
    executableExists: true,
    startupMs: null,
    exitCode: null,
    error: null,
    recentOutput: [],
    logPath: "sidecar.log",
    shellLogPath: "shell.log",
  };
}

function makeProject(id: string): ProjectData {
  return {
    schemaVersion: 1,
    id,
    name: `Session ${id}`,
    sourcePath: null,
    sourceFileName: null,
    duration: 120,
    step: 1,
    transcriptId: null,
    transcript: null,
    audioPath: null,
    basePrompt: "",
    promptPresetId: null,
    sessionGuide: "",
    clips: [],
    selectedClipId: null,
    subtitles: {},
    export: { ...DEFAULT_EXPORT_SETTINGS },
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    config: defaultProjectConfig(),
  };
}

test.describe("wave 4 reliability", () => {
  test("applySidecarShellStatus enforces monotonic generation and phase and hides token", () => {
    resetSidecarShellStatusForTests();
    const ready = applySidecarShellStatus(
      makeSnapshot(2, "ready", "http://127.0.0.1:51234"),
      "super-secret-token",
    );
    expect(ready.phase).toBe("ready");
    expect(ready.generation).toBe(2);
    expect("token" in ready).toBe(false);

    // Stale generation is ignored.
    const stale = applySidecarShellStatus(makeSnapshot(1, "exited"));
    expect(stale.generation).toBe(2);
    expect(stale.phase).toBe("ready");

    // Same-generation regression back to "starting" is ignored.
    const regressed = applySidecarShellStatus(makeSnapshot(2, "starting"));
    expect(regressed.phase).toBe("ready");
    expect(getSidecarShellStatus()?.phase).toBe("ready");

    // Newer generation is accepted.
    const newer = applySidecarShellStatus(makeSnapshot(3, "starting"));
    expect(newer.generation).toBe(3);
    expect(newer.phase).toBe("starting");
    resetSidecarShellStatusForTests();
  });

  test("sessionWriteQueue pairs onDropped callbacks per merge and stops after maxRetries", async () => {
    const dropped: string[] = [];
    const queueMissing = createSessionWriteQueue({
      write: async () => "written",
      load: async () => null,
    });
    queueMissing.enqueueMerge(
      "missing-1",
      (p) => p,
      () => dropped.push("first"),
    );
    queueMissing.enqueueMerge(
      "missing-1",
      (p) => p,
      () => dropped.push("second"),
    );
    expect(await queueMissing.flush(1000)).toBe(true);
    expect(dropped).toEqual(["first", "second"]);

    let attempts = 0;
    const abandoned: string[] = [];
    const queueRetry = createSessionWriteQueue({
      write: async () => {
        attempts += 1;
        throw new Error("disk full");
      },
      retryDelayMs: 5,
      maxRetries: 2,
    });
    queueRetry.enqueueMerge(
      "broken",
      (p) => p,
      () => abandoned.push("abandoned"),
    );
    // Drive retries via explicit flush isn't needed with 5ms base backoff.
    queueRetry.enqueue(makeProject("broken"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(attempts).toBe(3); // initial attempt + 2 retries
    expect(abandoned).toEqual(["abandoned"]);
    expect(queueRetry.pending()).toBe(0);
  });

  test("startProjectAutosave skips clean sessions and saves dirty sessions after trailing debounce", async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    const saved = new Map<string, string>();
    const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
    let nextTimerId = 1;

    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => saved.get(k) ?? null,
      setItem: (k: string, v: string) => {
        saved.set(k, v);
      },
      removeItem: (k: string) => {
        saved.delete(k);
      },
      key: (i: number) => [...saved.keys()][i] ?? null,
      get length() {
        return saved.size;
      },
      clear: () => saved.clear(),
    };
    (globalThis as { window?: unknown }).window = {
      setTimeout: (fn: () => void, ms = 0) => {
        const id = nextTimerId++;
        scheduled.push({ id, fn, ms });
        return id;
      },
      clearTimeout: (id: number) => {
        const idx = scheduled.findIndex((item) => item.id === id);
        if (idx >= 0) scheduled.splice(idx, 1);
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    useSettingsStore.setState((s) => ({
      storage: { ...s.storage, autosaveIntervalMs: 30_000 },
    }));
    const project = makeProject("clean-vs-dirty");
    useProjectStore.setState({
      project,
      dirty: false,
      autosavedAt: Date.now(),
      lastAutosaveError: null,
    });
    const stop = startProjectAutosave();
    try {
      // Updating state reference while dirty remains false must not schedule autosave.
      useProjectStore.setState({ project: { ...project }, dirty: false });
      expect(scheduled).toHaveLength(0);

      // Marking dirty schedules a trailing debounce (~800ms).
      useProjectStore.setState({ project: { ...project, name: "Edited" }, dirty: true });
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0].ms).toBeLessThanOrEqual(800);
      scheduled[0].fn();
      expect(saved.has("tafseer.autosave.v1.clean-vs-dirty")).toBe(true);
      expect(useProjectStore.getState().dirty).toBe(false);
    } finally {
      stop();
      useProjectStore.setState({ project: null, dirty: false, autosavedAt: null });
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  });

  test("streamRenderBatch decodes CRLF split across chunk boundaries", async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    };
    const encoder = new TextEncoder();
    const chunks = [
      'event: progress\r\ndata: {"clip_index":0,"progress":0.5}\r',
      '\n\r\nevent: done\r\ndata: {"rendered_clips":1,"failed_clips":0}\r\n\r\n',
    ];
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      )) as typeof fetch;

    const events: RenderEvent[] = [];
    try {
      const result = await streamRenderBatch(
        {
          project_name: "Lecture",
          source_path: null,
          transcript_id: "tx-1",
          clips: [],
          resolution: "1080x1920",
          framing: "blur-fill",
          use_nvenc: false,
          export_srt: false,
          output_dir: null,
          filename_template: "{LectureName}.mp4",
          subtitle_timebase: "clip",
          styles: {
            arabic: {
              font: "Noto Naskh Arabic",
              size: 66,
              primary_color: "#FFD37A",
              outline: 2,
              outline_color: "#000000",
              box_opacity: 0.6,
              bold: true,
              margin_v: 268,
            },
            thai: {
              font: "Leelawadee UI",
              size: 46,
              primary_color: "#FFFFFF",
              outline: 2,
              outline_color: "#000000",
              box_opacity: 0.6,
              bold: true,
              margin_v: 130,
            },
          },
        },
        (event) => events.push(event),
      );
      expect(result.completed).toBe(true);
      expect(events.map((e) => e.event)).toEqual(["progress", "done"]);
      expect(events[0].progress).toBe(0.5);
    } finally {
      globalThis.fetch = prevFetch;
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
