import { expect, test } from "@playwright/test";

import {
  defaultProjectConfig,
  globalConfigFrom,
  glossaryPairs,
  normalizeProjectConfig,
  resolveSessionConfig,
  seedProjectConfig,
} from "../../src/lib/projectConfig";
import { parseProjectFile, serializeProject } from "../../src/lib/projectFile";
import type { ProjectConfig, ProjectData } from "../../src/lib/projectTypes";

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
  glossary: [
    { id: "g1", find: "อัลเลาะห์", replace: "อัลลอฮฺ", enabled: true },
    { id: "g2", find: "off", replace: "", enabled: false },
  ],
};

function makeProject(patch: Partial<ProjectData> = {}): ProjectData {
  return {
    schemaVersion: 1,
    id: "session-1",
    name: "Lecture",
    sourcePath: "/videos/lecture.mp4",
    sourceFileName: "lecture.mp4",
    duration: 600,
    step: 2,
    transcriptId: null,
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

test.describe("session config snapshot", () => {
  test("a new session copies the globals, not a reference to them", () => {
    const config = seedProjectConfig(globalConfigFrom(GLOBALS));
    expect(config.arabic.fontSize).toBe(64);
    expect(config.glossary).toHaveLength(2);

    // Later global changes must not reach the session.
    const changed = { ...GLOBALS, editor: { ...GLOBALS.editor, maxCharsPerLine: 12 } };
    const resolved = resolveSessionConfig({ config }, changed);
    expect(resolved.maxCharsPerLine).toBe(40);
  });

  test("a session without a snapshot follows the globals", () => {
    const resolved = resolveSessionConfig({}, GLOBALS);
    expect(resolved.maxCharsPerLine).toBe(40);
    expect(resolved.arabic.fontSize).toBe(64);
  });

  test("the config survives a save and reload", () => {
    const config: ProjectConfig = {
      ...seedProjectConfig(globalConfigFrom(GLOBALS)),
      arabic: { ...seedProjectConfig(globalConfigFrom(GLOBALS)).arabic, fontSize: 72, verticalOffset: 12 },
      maxCharsPerLine: 28,
      stylePresetId: "large-thai",
      resolutionLocked: true,
    };
    const project = makeProject({ config });
    const reloaded = parseProjectFile(serializeProject(project));
    expect(reloaded.config?.arabic.fontSize).toBe(72);
    expect(reloaded.config?.arabic.verticalOffset).toBe(12);
    expect(reloaded.config?.maxCharsPerLine).toBe(28);
    expect(reloaded.config?.stylePresetId).toBe("large-thai");
    expect(reloaded.config?.resolutionLocked).toBe(true);
    expect(reloaded.config?.glossary).toHaveLength(2);
  });

  test("a project saved before the snapshot loads without a config", () => {
    const legacy = JSON.stringify({
      format: "tafseer-project",
      schemaVersion: 1,
      app: "Tafseer Clipper",
      savedAt: "2026-11-30T00:00:00.000Z",
      project: makeProject(),
    });
    const parsed = parseProjectFile(legacy);
    expect(parsed.config).toBeUndefined();
    // It follows the globals, which is the old behavior.
    expect(resolveSessionConfig(parsed, GLOBALS).maxCharsPerLine).toBe(40);
  });

  test("a malformed config is dropped instead of half-applied", () => {
    const broken = normalizeProjectConfig({ arabic: "nonsense" }, defaultProjectConfig());
    expect(broken?.arabic.fontSize).toBe(defaultProjectConfig().arabic.fontSize);
    expect(normalizeProjectConfig("nonsense", defaultProjectConfig())).toBeNull();
    expect(normalizeProjectConfig(null, defaultProjectConfig())).toBeNull();
  });

  test("omitted bold and autoPad preserve their fallback defaults instead of flipping to true", () => {
    const defaults = defaultProjectConfig();
    const parsed = normalizeProjectConfig({ arabic: {}, thai: {} }, defaults);
    expect(parsed?.arabic.bold).toBe(false);
    expect(parsed?.thai.bold).toBe(false);
    expect(parsed?.autoPad).toBe(true);

    const falseFallback = { ...defaults, autoPad: false };
    expect(normalizeProjectConfig({}, falseFallback)?.autoPad).toBe(false);
  });

  test("seedProjectConfig preserves stylePresetId when supplied", () => {
    const config = seedProjectConfig({
      ...globalConfigFrom(GLOBALS),
      stylePresetId: "large-thai",
    });
    expect(config.stylePresetId).toBe("large-thai");
  });

  test("only enabled glossary pairs with a match text are applied", () => {
    const config = seedProjectConfig(globalConfigFrom(GLOBALS));
    expect(glossaryPairs(config)).toEqual({ "อัลเลาะห์": "อัลลอฮฺ" });
  });

  test("changing every global leaves a saved session's config untouched", () => {
    const config = seedProjectConfig(globalConfigFrom(GLOBALS));
    const project = makeProject({ config });
    const saved = serializeProject(project);

    const changed = {
      ...GLOBALS,
      arabic: { ...GLOBALS.arabic, fontSize: 99 },
      editor: { ...GLOBALS.editor, cutBufferSeconds: 1.5, maxCharsPerLine: 10 },
    };
    const reloaded = parseProjectFile(saved);
    expect(resolveSessionConfig(reloaded, changed).arabic.fontSize).toBe(64);
    expect(resolveSessionConfig(reloaded, changed).maxCharsPerLine).toBe(40);
    expect(resolveSessionConfig(reloaded, changed).cutBufferSeconds).toBe(0.3);
  });
});
