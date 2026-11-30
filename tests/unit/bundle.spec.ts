import { expect, test } from "@playwright/test";

import { normalizeOutputDir } from "../../src/lib/filenameTemplate";
import { fontFilesForSession } from "../../src/lib/sessionBundle";
import type { FontInfo } from "../../src/lib/api";
import type { ProjectData, ProjectConfig } from "../../src/lib/projectTypes";

function makeConfig(patch: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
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
    cutBufferSeconds: 0.3,
    autoPad: true,
    maxCharsPerLine: 40,
    subtitleMaxLines: 2,
    language: "th",
    glossary: [],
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

const FONTS: FontInfo[] = [
  {
    family: "My Custom Face",
    style: "Regular",
    path: "C:/fonts/MyCustomFace-Regular.ttf",
    format: "ttf",
  },
  {
    family: "Another Face",
    style: "Bold",
    path: "C:/fonts/AnotherFace-Bold.ttf",
    format: "ttf",
  },
];

test.describe("output folder normalization", () => {
  test("stray whitespace and trailing separators are removed", () => {
    expect(normalizeOutputDir("  C:\\out  ")).toBe("C:\\out");
    expect(normalizeOutputDir("C:\\out\\")).toBe("C:\\out");
    expect(normalizeOutputDir("C:\\out\\\\")).toBe("C:\\out");
    expect(normalizeOutputDir("/home/user/exports/")).toBe("/home/user/exports");
  });

  test("an empty folder means 'next to the lecture'", () => {
    expect(normalizeOutputDir("")).toBeNull();
    expect(normalizeOutputDir("   ")).toBeNull();
    expect(normalizeOutputDir(null)).toBeNull();
    expect(normalizeOutputDir(undefined)).toBeNull();
  });

  test("a drive root keeps its separator", () => {
    expect(normalizeOutputDir("C:\\")).toBe("C:\\");
    expect(normalizeOutputDir("/")).toBe("/");
  });

  test("a folder in the middle of a path is untouched", () => {
    expect(normalizeOutputDir("C:\\out\\exports")).toBe("C:\\out\\exports");
  });
});

test.describe("bundle fonts", () => {
  test("the fonts the session's styles reference travel with it", () => {
    const config = makeConfig({
      arabic: { ...makeConfig().arabic, fontFamily: "My Custom Face" },
      thai: { ...makeConfig().thai, fontFamily: "My Custom Face" },
    });
    const files = fontFilesForSession(makeProject({ config }), FONTS);
    expect(files).toEqual(["C:/fonts/MyCustomFace-Regular.ttf"]);
  });

  test("a session with only built-in fonts carries none", () => {
    expect(fontFilesForSession(makeProject({ config: makeConfig() }), FONTS)).toEqual([]);
  });

  test("a session without a settings block carries none", () => {
    expect(fontFilesForSession(makeProject(), FONTS)).toEqual([]);
  });

  test("no session carries none", () => {
    expect(fontFilesForSession(null, FONTS)).toEqual([]);
  });
});
