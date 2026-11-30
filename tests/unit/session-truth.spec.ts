import { expect, test } from "@playwright/test";

import { serializeProject } from "../../src/lib/projectFile";
import { parseProjectPayload } from "../../src/lib/projectFile";
import { applyTaskResult } from "../../src/lib/taskResults";
import { isSessionAssetPath } from "../../src/lib/sessionAssets";
import type { ProjectClip, ProjectData, RenderRecord } from "../../src/lib/projectTypes";

function makeProject(patch: Partial<ProjectData> = {}): ProjectData {
  return {
    schemaVersion: 1,
    id: "session-1",
    name: "Lecture",
    sourcePath: "/videos/lecture.mp4",
    sourceFileName: "lecture.mp4",
    duration: 600,
    step: 3,
    transcriptId: "t1",
    transcript: null,
    audioPath: null,
    basePrompt: "",
    promptPresetId: null,
    sessionGuide: "",
    clips: [],
    selectedClipId: null,
    subtitles: {},
    export: {
      resolution: "1080x1920",
      framing: "blur-fill",
      useNvenc: true,
      exportSrt: true,
      filenameTemplate: "{LectureName}_Clip{01}.mp4",
      outputDir: null,
    },
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    ...patch,
  };
}

function makeClip(id: string, patch: Partial<ProjectClip> = {}): ProjectClip {
  return {
    id,
    title: `Clip ${id}`,
    rationale: "",
    start: 10,
    end: 40,
    speechStart: 12,
    speechEnd: 38,
    approved: true,
    createdAt: 1,
    ...patch,
  };
}

test.describe("provenance", () => {
  test("a transcription records the engine that produced it", () => {
    const merged = applyTaskResult(makeProject(), {
      kind: "transcribe",
      transcriptId: "t2",
      transcript: { language: "th", segments: [] },
      duration: 600,
      audioPath: null,
      provenance: { transcription: { mode: "local", model: "large-v3" } },
    });
    expect(merged.provenance?.transcription).toEqual({ mode: "local", model: "large-v3" });
  });

  test("provenance accumulates rather than replacing", () => {
    let project = makeProject();
    project = applyTaskResult(project, {
      kind: "transcribe",
      transcriptId: "t2",
      transcript: { language: "th", segments: [] },
      duration: 600,
      audioPath: null,
      provenance: { transcription: { mode: "local", model: "large-v3" } },
    });
    project = applyTaskResult(project, {
      kind: "discovery",
      proposals: [],
      replaceAll: false,
      provenance: { analysis: { mode: "cloud", model: "gpt-x" } },
    });
    expect(project.provenance?.transcription?.model).toBe("large-v3");
    expect(project.provenance?.analysis?.model).toBe("gpt-x");
  });

  test("provenance survives a save and reload", () => {
    const project = makeProject({
      provenance: {
        transcription: { mode: "local", model: "large-v3" },
        analysis: { mode: "cloud", model: null },
        stylePresetId: "studio-default",
      },
    });
    const reloaded = parseProjectPayload(JSON.parse(serializeProject(project)));
    expect(reloaded.provenance?.transcription?.model).toBe("large-v3");
    expect(reloaded.provenance?.stylePresetId).toBe("studio-default");
  });

  test("a malformed provenance block is dropped, not half-applied", () => {
    const project = makeProject();
    const payload = JSON.parse(serializeProject(project));
    payload.project.provenance = "nonsense";
    const reloaded = parseProjectPayload(payload);
    expect(reloaded.provenance).toBeUndefined();
  });
});

test.describe("render history", () => {
  test("a render record survives a save and reload", () => {
    const record: RenderRecord = {
      status: "done",
      renderedAt: 1_700_000_000_000,
      outputPath: "C:/out/clip-1.mp4",
      srtPath: "C:/out/clip-1.srt",
      encoder: "h264_nvenc",
      detail: null,
    };
    const project = makeProject({ renders: { "clip-1": record } });
    const reloaded = parseProjectPayload(JSON.parse(serializeProject(project)));
    expect(reloaded.renders?.["clip-1"]).toEqual(record);
  });

  test("a failed render is recorded with its reason", () => {
    const record: RenderRecord = {
      status: "error",
      renderedAt: 1_700_000_000_000,
      outputPath: null,
      srtPath: null,
      encoder: null,
      detail: "Encoder failed",
    };
    const project = makeProject({ renders: { "clip-2": record } });
    const reloaded = parseProjectPayload(JSON.parse(serializeProject(project)));
    expect(reloaded.renders?.["clip-2"]?.status).toBe("error");
    expect(reloaded.renders?.["clip-2"]?.detail).toBe("Encoder failed");
  });

  test("an empty history is not written at all", () => {
    const project = makeProject({ renders: {} });
    const payload = JSON.parse(serializeProject(project));
    expect(payload.project.renders).toBeUndefined();
  });
});

test.describe("legacy clip bounds", () => {
  test("a clip whose bounds equal its speech bounds is marked legacy", () => {
    const project = makeProject({
      clips: [makeClip("c1", { start: 10, end: 40, speechStart: 10, speechEnd: 40 })],
    });
    const reloaded = parseProjectPayload(JSON.parse(serializeProject(project)));
    expect(reloaded.clips[0].legacyBounds).toBe(true);
  });

  test("a clip with separate speech bounds is not marked legacy", () => {
    const project = makeProject({
      clips: [makeClip("c1", { start: 10, end: 40, speechStart: 12, speechEnd: 38 })],
    });
    const reloaded = parseProjectPayload(JSON.parse(serializeProject(project)));
    expect(reloaded.clips[0].legacyBounds).toBeUndefined();
  });

  test("an explicit legacy flag is kept", () => {
    const project = makeProject({
      clips: [
        makeClip("c1", { start: 10, end: 40, speechStart: 12, speechEnd: 38, legacyBounds: true }),
      ],
    });
    const reloaded = parseProjectPayload(JSON.parse(serializeProject(project)));
    expect(reloaded.clips[0].legacyBounds).toBe(true);
  });
});

test.describe("session asset paths", () => {
  test("a relative assets path is recognized", () => {
    expect(isSessionAssetPath("assets/clip-1.png")).toBe(true);
    expect(isSessionAssetPath("assets/nested/clip-1.png")).toBe(false);
    expect(isSessionAssetPath("C:/videos/clip-1.png")).toBe(false);
    expect(isSessionAssetPath("blob:http://localhost/abc")).toBe(false);
    expect(isSessionAssetPath("")).toBe(false);
    expect(isSessionAssetPath(null)).toBe(false);
  });
});
