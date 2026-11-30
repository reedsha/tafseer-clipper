import { expect, test } from "@playwright/test";

import { applyTaskResult } from "../../src/lib/taskResults";
import type {
  MediaInsert,
  ProjectClip,
  ProjectData,
  SubtitleCue,
  TranscriptData,
} from "../../src/lib/projectTypes";

function makeClip(id: string, approved = true): ProjectClip {
  return {
    id,
    title: `Clip ${id}`,
    rationale: "",
    start: 10,
    end: 40,
    speechStart: 12,
    speechEnd: 38,
    approved,
    createdAt: 1,
  };
}

function makeCue(id: string, patch: Partial<SubtitleCue> = {}): SubtitleCue {
  return { id, start: 0, end: 2, arabic: "", thai: `line ${id}`, ...patch };
}

function makeInsert(id: string): MediaInsert {
  return {
    id,
    kind: "image",
    path: `assets/${id}.png`,
    name: `${id}.png`,
    start: 0,
    end: 5,
    sourceStart: 0,
    sourceDuration: null,
    rect: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 },
    fit: "contain",
    muted: true,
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
    clips: [makeClip("a")],
    selectedClipId: "a",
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

function makeTranscript(text: string): TranscriptData {
  return {
    language: "th",
    segments: [{ id: 0, start: 0, end: 2, text }],
  };
}

test.describe("transcribe merge", () => {
  test("keeps reviewed and edited tracks and drops untouched ones", () => {
    const project = makeProject({
      subtitles: {
        a: [makeCue("a1", { edited: true })],
        b: [makeCue("b1", { reviewed: true })],
        c: [makeCue("c1")],
      },
    });
    const merged = applyTaskResult(project, {
      kind: "transcribe",
      transcriptId: "t2",
      transcript: makeTranscript("new"),
      duration: 600,
      audioPath: "/work/audio.wav",
    });
    expect(Object.keys(merged.subtitles).sort()).toEqual(["a", "b"]);
    expect(merged.transcriptId).toBe("t2");
    expect(merged.step).toBe(2);
  });

  test("a subtitle-only re-transcribe reuses the full clip and keeps its work", () => {
    const full = makeClip("full");
    const project = makeProject({
      mode: "subtitle-only",
      clips: [full],
      selectedClipId: "full",
      step: 3,
      subtitles: { full: [makeCue("f1", { edited: true })] },
      inserts: { full: [makeInsert("logo")] },
    });
    const merged = applyTaskResult(project, {
      kind: "transcribe",
      transcriptId: "t2",
      transcript: makeTranscript("new"),
      duration: 600,
      audioPath: null,
    });
    expect(merged.clips.map((clip) => clip.id)).toEqual(["full"]);
    expect(merged.selectedClipId).toBe("full");
    expect(Object.keys(merged.subtitles)).toEqual(["full"]);
    expect(Object.keys(merged.inserts ?? {})).toEqual(["full"]);
    expect(merged.step).toBe(3);
  });
});

test.describe("discovery merge", () => {
  test("cleans orphaned subtitle and insert tracks together", () => {
    const project = makeProject({
      clips: [makeClip("a")],
      subtitles: { a: [makeCue("a1")], gone: [makeCue("g1")] },
      inserts: { a: [makeInsert("logo")], gone: [makeInsert("stale")] },
    });
    const merged = applyTaskResult(project, {
      kind: "discovery",
      proposals: [makeClip("b")],
      replaceAll: false,
    });
    expect(merged.clips.map((clip) => clip.id).sort()).toEqual(["a", "b"]);
    expect(Object.keys(merged.subtitles)).toEqual(["a"]);
    expect(Object.keys(merged.inserts ?? {})).toEqual(["a"]);
  });

  test("an empty re-roll never throws away the deck being reviewed", () => {
    const project = makeProject({
      subtitles: { a: [makeCue("a1", { edited: true })] },
      inserts: { a: [makeInsert("logo")] },
    });
    const merged = applyTaskResult(project, {
      kind: "discovery",
      proposals: [],
      replaceAll: true,
    });
    expect(merged).toBe(project);
  });
});
