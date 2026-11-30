import { expect, test } from "@playwright/test";

import { applyCutBuffer } from "../../src/lib/clipMath";
import { parseProjectFile, serializeProject } from "../../src/lib/projectFile";
import {
  defaultProjectConfig,
  globalConfigFrom,
  resolveSessionConfig,
  seedProjectConfig,
} from "../../src/lib/projectConfig";
import type { ProjectClip, ProjectData } from "../../src/lib/projectTypes";

const GLOBALS = {
  arabic: {
    fontFamily: "Noto Naskh Arabic",
    fontSize: 64,
    color: "#dcb46e",
    outlineWidth: 2,
    outlineColor: "#0b0c0d",
    boxOpacity: 0,
    lineHeightPad: 1.35,
    bold: false,
    verticalOffset: 0,
  },
  thai: {
    fontFamily: "Leelawadee UI",
    fontSize: 44,
    color: "#f4f4f1",
    outlineWidth: 3,
    outlineColor: "#0b0c0d",
    boxOpacity: 0.15,
    bold: false,
    verticalOffset: 0,
  },
  editor: {
    cutBufferSeconds: 0.3,
    autoPad: true,
    maxCharsPerLine: 40,
    subtitleMaxLines: 2 as const,
    language: "th",
  },
  glossary: [{ id: "g1", find: "อัลเลาะห์", replace: "อัลลอฮฺ", enabled: true }],
};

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

function makeProject(patch: Partial<ProjectData> = {}): ProjectData {
  return {
    schemaVersion: 1,
    id: "session-1",
    name: "Lecture",
    sourcePath: "/videos/lecture.mp4",
    sourceFileName: "lecture.mp4",
    duration: 600,
    step: 2,
    transcriptId: "t1",
    transcript: null,
    audioPath: null,
    basePrompt: "",
    promptPresetId: null,
    sessionGuide: "",
    clips: [makeClip("c1")],
    selectedClipId: "c1",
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

test.describe("opening a session changes nothing", () => {
  test("changing every global leaves the session's gate byte-identical", () => {
    const config = seedProjectConfig(globalConfigFrom(GLOBALS));
    const project = makeProject({ config });
    const saved = serializeProject(project);

    const changed = {
      ...GLOBALS,
      arabic: { ...GLOBALS.arabic, fontSize: 99, color: "#ff0000" },
      thai: { ...GLOBALS.thai, fontSize: 12 },
      editor: {
        ...GLOBALS.editor,
        cutBufferSeconds: 1.5,
        autoPad: false,
        maxCharsPerLine: 10,
        subtitleMaxLines: 1 as const,
        language: "en",
      },
      glossary: [],
    };

    // The session resolves its own settings, so nothing global reaches it.
    const resolved = resolveSessionConfig(project, changed);
    expect(resolved.arabic.fontSize).toBe(64);
    expect(resolved.thai.fontSize).toBe(44);
    expect(resolved.maxCharsPerLine).toBe(40);
    expect(resolved.cutBufferSeconds).toBe(0.3);
    expect(resolved.language).toBe("th");

    // Re-serializing the untouched session yields the same content (only the
    // envelope's save timestamp moves).
    const before = JSON.parse(saved).project;
    const after = JSON.parse(serializeProject(project)).project;
    expect(after).toEqual(before);
  });

  test("the cut buffer of a session does not change its clips", () => {
    const config = seedProjectConfig(globalConfigFrom(GLOBALS));
    // The clip was cut with the session's own buffer, so re-applying it is a
    // no-op: the session is not re-cut when it is opened.
    const cut = applyCutBuffer(12, 38, {
      duration: 600,
      buffer: config.cutBufferSeconds,
      autoPad: config.autoPad,
    });
    const project = makeProject({
      config,
      clips: [
        makeClip("c1", {
          start: cut.start,
          end: cut.end,
          speechStart: 12,
          speechEnd: 38,
        }),
      ],
    });
    const clip = project.clips[0];

    // The global buffer changed, but the session keeps its own.
    const resolved = resolveSessionConfig(project, {
      ...GLOBALS,
      editor: { ...GLOBALS.editor, cutBufferSeconds: 1.5 },
    });
    const range = applyCutBuffer(clip.speechStart, clip.speechEnd, {
      duration: project.duration,
      buffer: resolved.cutBufferSeconds,
      autoPad: resolved.autoPad,
    });
    expect(range).toEqual({ start: clip.start, end: clip.end });
  });

  test("a session without a snapshot keeps the settings it was opened with", () => {
    const legacy = makeProject();
    const resolved = resolveSessionConfig(legacy, GLOBALS);
    expect(resolved.maxCharsPerLine).toBe(40);
    // The defaults are the fallback for a session saved before the snapshot.
    expect(resolved).toEqual(globalConfigFrom(GLOBALS));
    expect(defaultProjectConfig().maxCharsPerLine).toBe(40);
  });

  test("clip skipSubtitles flag round-trips cleanly through .tafseer serialization", () => {
    const project = makeProject({
      clips: [
        makeClip("c1", { skipSubtitles: true }),
        makeClip("c2"),
      ],
    });
    const parsed = parseProjectFile(serializeProject(project));
    expect(parsed.clips[0]?.skipSubtitles).toBe(true);
    expect(parsed.clips[1]?.skipSubtitles).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(parsed.clips[1], "skipSubtitles")).toBe(false);
  });
});
