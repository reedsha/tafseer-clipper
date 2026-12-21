import { create } from "zustand";
import { persist } from "zustand/middleware";

import {
  getHealth,
  getSidecarUrl,
  isSidecarBootPending,
  type FontInfo,
  type HealthResponse,
} from "@/lib/api";
import { unloadAllImportedFonts, unloadImportedFont } from "@/lib/fonts";
import { isDesktopRuntime } from "@/lib/projectFile";
import {
  fetchSidecarShellStatus,
  getSidecarShellStatus,
  restartDesktopSidecar,
  type SidecarShellStatus,
} from "@/lib/sidecar";
import {
  DEFAULT_ARABIC_STYLE,
  DEFAULT_THAI_STYLE,
} from "@/lib/projectDefaults";
import type { GlobalConfigSource } from "@/lib/projectConfig";
import {
  captureLegacyPlaintextKeysOnce,
  loadDesktopSecrets,
  persistDesktopSecrets,
} from "@/lib/secrets";
import {
  coerceToRange,
  NUMERIC_LIMITS,
  type NumericLimitKey,
} from "@/lib/settingsLimits";

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export type EngineMode = "local" | "cloud";

/** Interface language; Thai entries may fall back to English until reviewed. */
export type UiLanguage = "en" | "th";
export type ComputeType = "int8" | "float16" | "float32";
export type FramingMode = "blur-fill" | "center-crop";
export type Resolution = "1920x1080" | "1080x1920";

export interface CloudProviderSettings {
  baseUrl: string;
  apiKey: string;
  /** One cloud AI model for clip finding and Arabic verification. */
  model: string;
  timeout: number;
}

export interface OllamaSettings {
  baseUrl: string;
  model: string;
}

/**
 * Cloud speech-to-text settings.
 *
 * `baseUrl`/`apiKey` are an *optional* dedicated speech service. Empty means
 * "use the AI connection" — correct for providers that host both chat and
 * audio endpoints (OpenAI, Groq). Providers that only offer chat (the Vercel
 * AI Gateway's OpenAI-compat route, DeepSeek, …) require their own entry, or
 * every upload fails with a 404.
 */
export interface CloudSttSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Optional cloud model used only for the isolated Arabic recitation pass. */
  arabicModel: string;
}

export interface WhisperSettings {
  model: string;
  computeType: ComputeType;
  autoUnload: boolean;
}

/** The System One slots from docs/DECISION_MODELS_PLAN.md. */
export type DecisionSlotId = "analysis";
export type DecisionSlotMode = "local" | "cloud";
/** Two wire formats exist; `auto` is measured once by Test, then remembered. */
export type DecisionFormat = "auto" | "systemone" | "decisions";

/**
 * One fast-judgment slot. Judgments are always on: the `enabled` field is kept
 * so older settings backups still load, but coercion forces it to `true` — an
 * empty model (or an unreachable service) is what makes a step use its standard
 * path. The connection address and key are never duplicated here; they are
 * reused from `ollama` / `cloud`.
 */
export interface DecisionSlotSettings {
  /** Always `true`; retained only for backward-compatible settings backups. */
  enabled: boolean;
  mode: DecisionSlotMode;
  model: string;
  format: DecisionFormat;
  /** Advanced: a full judgment URL that replaces the built-in path. */
  endpointUrl: string;
}

export type DecisionSlots = Record<DecisionSlotId, DecisionSlotSettings>;

export interface ArabicStyle {
  fontFamily: string;
  fontSize: number;
  color: string;
  outlineWidth: number;
  outlineColor: string;
  boxOpacity: number;
  /** Multiplier that keeps Arabic diacritics from clipping. */
  lineHeightPad: number;
  bold: boolean;
  /** Vertical move from the default anchor, in export-frame pixels. */
  verticalOffset: number;
}

export interface ThaiStyle {
  fontFamily: string;
  fontSize: number;
  color: string;
  outlineWidth: number;
  outlineColor: string;
  boxOpacity: number;
  bold: boolean;
  /** Vertical move from the default anchor, in export-frame pixels. */
  verticalOffset: number;
}

export interface StylePreset {
  id: string;
  name: string;
  arabic: ArabicStyle;
  thai: ThaiStyle;
}

export interface GlossaryEntry {
  id: string;
  find: string;
  replace: string;
  enabled: boolean;
}

export interface EditorDefaults {
  cutBufferSeconds: number;
  autoPad: boolean;
  /** Seconds the Step 2 waveform edge buttons grow/trim the clip by. */
  edgeButtonStepSeconds: number;
  /** Seconds the Step 2 Shift/Alt + arrow shortcuts grow/trim the clip by. */
  edgeKeyStepSeconds: number;
  /** When true the keyboard step follows the button step. */
  edgeShareStep: boolean;
  filenameTemplate: string;
  maxCharsPerLine: number;
  /** Physical lines per subtitle cue: 1 or 2 (default 2). */
  subtitleMaxLines: 1 | 2;
  resolution: Resolution;
  framing: FramingMode;
  useNvenc: boolean;
  exportSrt: boolean;
  language: string;
}

/** Saved editorial policies for Step 2 clip discovery. */
export interface PromptPreset {
  id: string;
  name: string;
  description: string;
  prompt: string;
}

export interface StorageSettings {
  autosaveIntervalMs: number;
  /**
   * Retired: sessions always live in the app data folder. The value is still
   * read so a one-time migration can find legacy auto-saves that were written to
   * a custom folder; it is no longer editable in Settings.
   */
  projectFolder: string;
}

export interface SidecarState {
  status: "unknown" | "checking" | "online" | "offline";
  health: HealthResponse | null;
  error: string | null;
  checkedAt: number | null;
}

export interface SettingsData {
  transcriptionMode: EngineMode;
  analysisMode: EngineMode;
  uiLanguage: UiLanguage;
  cloud: CloudProviderSettings;
  ollama: OllamaSettings;
  cloudStt: CloudSttSettings;
  whisper: WhisperSettings;
  decisionSlots: DecisionSlots;
  arabic: ArabicStyle;
  thai: ThaiStyle;
  presets: StylePreset[];
  activePresetId: string | null;
  promptPresets: PromptPreset[];
  glossary: GlossaryEntry[];
  editor: EditorDefaults;
  storage: StorageSettings;
  importedFonts: FontInfo[];
  fontsDir: string | null;
}

export interface SettingsState extends SettingsData {
  sidecar: SidecarState;

  setTranscriptionMode: (mode: EngineMode) => void;
  setAnalysisMode: (mode: EngineMode) => void;
  setUiLanguage: (language: UiLanguage) => void;
  updateCloud: (patch: Partial<CloudProviderSettings>) => void;
  updateOllama: (patch: Partial<OllamaSettings>) => void;
  updateCloudStt: (patch: Partial<CloudSttSettings>) => void;
  updateWhisper: (patch: Partial<WhisperSettings>) => void;
  updateDecisionSlot: (slot: DecisionSlotId, patch: Partial<DecisionSlotSettings>) => void;
  updateArabic: (patch: Partial<ArabicStyle>) => void;
  updateThai: (patch: Partial<ThaiStyle>) => void;
  updateEditor: (patch: Partial<EditorDefaults>) => void;
  updateStorage: (patch: Partial<StorageSettings>) => void;

  setImportedFonts: (fonts: FontInfo[], fontsDir: string | null) => void;
  removeImportedFont: (key: string, options?: { deleteFile?: boolean }) => void;

  /**
   * Save the current typography as a new preset. The styles can be passed
   * explicitly when they come from a session rather than the global defaults.
   */
  createPreset: (name: string, styles?: { arabic: ArabicStyle; thai: ThaiStyle }) => string;
  renamePreset: (id: string, name: string) => void;
  deletePreset: (id: string) => void;
  applyPreset: (id: string) => void;
  /**
   * Overwrite a preset with the current Arabic/Thai typography. The styles can
   * be passed explicitly when they come from a session rather than the
   * global defaults.
   */
  updatePreset: (id: string, styles?: { arabic: ArabicStyle; thai: ThaiStyle }) => void;

  addPromptPreset: (preset: Omit<PromptPreset, "id">) => string;
  updatePromptPreset: (id: string, patch: Partial<Omit<PromptPreset, "id">>) => void;
  deletePromptPreset: (id: string) => void;

  addGlossaryEntry: () => void;
  updateGlossaryEntry: (id: string, patch: Partial<Omit<GlossaryEntry, "id">>) => void;
  removeGlossaryEntry: (id: string) => void;

  exportSettings: (options?: { includeApiKeys?: boolean }) => string;
  importSettings: (text: string) => { ok: true } | { ok: false; error: string };
  resetSettings: () => void;

  refreshHealth: (options?: {
    background?: boolean;
    force?: boolean;
    restartIfStopped?: boolean;
  }) => Promise<void>;
  syncShellSidecarStatus: (shell: SidecarShellStatus | null) => void;
}

/* -------------------------------------------------------------------------- */
/* Defaults                                                                    */
/* -------------------------------------------------------------------------- */

const STORAGE_KEY = "tafseer.settings.v1";
const SETTINGS_FORMAT = "tafseer-settings";

const DEFAULT_ARABIC: ArabicStyle = { ...DEFAULT_ARABIC_STYLE };

const DEFAULT_THAI: ThaiStyle = { ...DEFAULT_THAI_STYLE };

function preset(id: string, name: string, arabic: ArabicStyle, thai: ThaiStyle): StylePreset {
  return { id, name, arabic, thai };
}

const DEFAULT_PRESETS: StylePreset[] = [
  preset("studio-default", "Studio default", { ...DEFAULT_ARABIC }, { ...DEFAULT_THAI }),
  preset(
    "large-thai",
    "Large Thai / gold Arabic",
    { ...DEFAULT_ARABIC, fontSize: 72, color: "#e2c07c" },
    { ...DEFAULT_THAI, fontSize: 54, outlineWidth: 4 },
  ),
  preset(
    "clean-white",
    "Clean white on dark",
    { ...DEFAULT_ARABIC, color: "#f0f0ec", outlineWidth: 3 },
    { ...DEFAULT_THAI, color: "#ffffff", boxOpacity: 0.45, outlineWidth: 2 },
  ),
];

/**
 * Ids of the presets the app ships with. The style editor's library splits
 * these from the user's own saved presets; every other id counts as saved.
 */
export const BUILTIN_PRESET_IDS: ReadonlySet<string> = new Set(
  DEFAULT_PRESETS.map((preset) => preset.id),
);

// No built-in clip-brief presets: the brief is the user's own editorial brief,
// seeded empty. Users can still save their own presets from the prompt drawer.
const DEFAULT_PROMPT_PRESETS: PromptPreset[] = [];

// Built-in ids shipped by earlier builds. Drop them from persisted settings so
// the removed defaults disappear for returning users too, without touching any
// presets the user actually created.
const LEGACY_BUILTIN_PROMPT_PRESET_IDS = new Set([
  "prompt-tiktok-hooks",
  "prompt-fiqh-qa",
  "prompt-prophets",
]);

const DEFAULT_GLOSSARY: GlossaryEntry[] = [
  { id: "glossary-1", find: "อัลเลาะห์", replace: "อัลลอฮฺ", enabled: true },
  { id: "glossary-2", find: "ซอฮาบะห์", replace: "เศาะฮาบะฮฺ", enabled: true },
];

/**
 * Fast-judgment slots start empty: a blank model keeps the deterministic and
 * generative paths exactly as they are until the editor picks a model.
 */
const DEFAULT_DECISION_SLOTS: DecisionSlots = {
  analysis: { enabled: true, mode: "local", model: "", format: "auto", endpointUrl: "" },
};

const DEFAULT_DATA: SettingsData = {
  transcriptionMode: "local",
  analysisMode: "cloud",
  uiLanguage: "en",
  cloud: {
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "",
    timeout: 120,
  },
  ollama: {
    baseUrl: "http://localhost:11434/v1",
    model: "",
  },
  cloudStt: {
    baseUrl: "",
    apiKey: "",
    model: "",
    arabicModel: "",
  },
  whisper: {
    // No model is present on a fresh install — the sidecar downloads one on
    // first transcription using its own backend default. Do not claim a model
    // the machine does not have yet.
    model: "",
    computeType: "int8",
    autoUnload: true,
  },
  decisionSlots: structuredClone(DEFAULT_DECISION_SLOTS),
  arabic: { ...DEFAULT_ARABIC },
  thai: { ...DEFAULT_THAI },
  presets: DEFAULT_PRESETS.map((item) => ({
    ...item,
    arabic: { ...item.arabic },
    thai: { ...item.thai },
  })),
  activePresetId: "studio-default",
  promptPresets: DEFAULT_PROMPT_PRESETS.map((item) => ({ ...item })),
  glossary: DEFAULT_GLOSSARY.map((entry) => ({ ...entry })),
  editor: {
    cutBufferSeconds: 0.3,
    autoPad: true,
    edgeButtonStepSeconds: 5,
    edgeKeyStepSeconds: 0.2,
    edgeShareStep: false,
    filenameTemplate: "{LectureName}_Clip{01}_{Title}.mp4",
    maxCharsPerLine: 40,
    subtitleMaxLines: 2,
    resolution: "1080x1920",
    framing: "blur-fill",
    useNvenc: true,
    exportSrt: true,
    language: "th",
  },
  storage: {
    autosaveIntervalMs: 15_000,
    projectFolder: "",
  },
  importedFonts: [],
  fontsDir: null,
};

const INITIAL_SIDECAR: SidecarState = {
  status: "unknown",
  health: null,
  error: null,
  checkedAt: null,
};

/* -------------------------------------------------------------------------- */
/* Coercion helpers (persist migrations + .json settings import)               */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Snap a persisted number to the range its control supports, so an imported
 * or older snapshot can never desync a slider from the value it shows.
 */
function asRangedNumber(value: unknown, fallback: number, key: NumericLimitKey): number {
  return coerceToRange(asNumber(value, fallback), fallback, NUMERIC_LIMITS[key]);
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asMode(value: unknown, fallback: EngineMode): EngineMode {
  return value === "local" || value === "cloud" ? value : fallback;
}

function asCompute(value: unknown, fallback: ComputeType): ComputeType {
  return value === "int8" || value === "float16" || value === "float32" ? value : fallback;
}

function asResolution(value: unknown, fallback: Resolution): Resolution {
  return value === "1920x1080" || value === "1080x1920" ? value : fallback;
}

function asFraming(value: unknown, fallback: FramingMode): FramingMode {
  return value === "blur-fill" || value === "center-crop" ? value : fallback;
}

function coerceArabic(value: unknown, fallback: ArabicStyle): ArabicStyle {
  if (!isRecord(value)) return { ...fallback };
  return {
    fontFamily: asString(value.fontFamily, fallback.fontFamily),
    fontSize: asRangedNumber(value.fontSize, fallback.fontSize, "arabicFontSize"),
    color: asString(value.color, fallback.color),
    outlineWidth: asRangedNumber(value.outlineWidth, fallback.outlineWidth, "arabicOutlineWidth"),
    outlineColor: asString(value.outlineColor, fallback.outlineColor),
    boxOpacity: asRangedNumber(value.boxOpacity, fallback.boxOpacity, "boxOpacity"),
    lineHeightPad: asRangedNumber(value.lineHeightPad, fallback.lineHeightPad, "arabicLineHeightPad"),
    bold: asBoolean(value.bold, fallback.bold),
    verticalOffset: asRangedNumber(value.verticalOffset, fallback.verticalOffset, "verticalOffset"),
  };
}

function coerceThai(value: unknown, fallback: ThaiStyle): ThaiStyle {
  if (!isRecord(value)) return { ...fallback };
  return {
    fontFamily: asString(value.fontFamily, fallback.fontFamily),
    fontSize: asRangedNumber(value.fontSize, fallback.fontSize, "thaiFontSize"),
    color: asString(value.color, fallback.color),
    outlineWidth: asRangedNumber(value.outlineWidth, fallback.outlineWidth, "thaiOutlineWidth"),
    outlineColor: asString(value.outlineColor, fallback.outlineColor),
    boxOpacity: asRangedNumber(value.boxOpacity, fallback.boxOpacity, "boxOpacity"),
    bold: asBoolean(value.bold, fallback.bold),
    verticalOffset: asRangedNumber(value.verticalOffset, fallback.verticalOffset, "verticalOffset"),
  };
}

function coercePresets(value: unknown, fallback: StylePreset[]): StylePreset[] {
  if (!Array.isArray(value)) return fallback;
  const presets: StylePreset[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = asString(item.id, "");
    const name = asString(item.name, "");
    if (!id || !name) continue;
    presets.push({
      id,
      name,
      arabic: coerceArabic(item.arabic, DEFAULT_ARABIC),
      thai: coerceThai(item.thai, DEFAULT_THAI),
    });
  }
  // An intentionally empty list must survive a restart; only a missing or
  // non-array value falls back to the built-in presets.
  return presets;
}

function coerceGlossary(value: unknown, fallback: GlossaryEntry[]): GlossaryEntry[] {
  if (!Array.isArray(value)) return fallback;
  const entries: GlossaryEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const find = asString(item.find, "");
    const replace = asString(item.replace, "");
    // A row that is still being typed (only one side filled) must survive a
    // restart; only a fully blank row carries no user content and is dropped.
    if (!find.trim() && !replace.trim()) continue;
    entries.push({
      id: asString(item.id, crypto.randomUUID()),
      find,
      replace,
      enabled: asBoolean(item.enabled, true),
    });
  }
  return entries;
}

function coercePromptPresets(value: unknown, fallback: PromptPreset[]): PromptPreset[] {
  if (!Array.isArray(value)) return fallback;
  const presets: PromptPreset[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = asString(item.id, "");
    const name = asString(item.name, "");
    const prompt = asString(item.prompt, "");
    if (!id || !name || !prompt.trim()) continue;
    if (LEGACY_BUILTIN_PROMPT_PRESET_IDS.has(id)) continue;
    presets.push({
      id,
      name,
      description: asString(item.description, ""),
      prompt,
    });
  }
  // Deleting every prompt preset must stick across restarts.
  return presets;
}

function asDecisionFormat(value: unknown, fallback: DecisionFormat): DecisionFormat {
  if (value === "auto" || value === "systemone" || value === "decisions") return value;
  // Older builds saved a vendor name rather than a wire format.
  if (value === "ollama" || value === "openrouter" || value === "typesafe" || value === "system-one") {
    return "systemone";
  }
  if (value === "perplexity" || value === "runware") return "decisions";
  return fallback;
}

function coerceDecisionSlots(value: unknown): DecisionSlots {
  const slots = structuredClone(DEFAULT_DECISION_SLOTS);
  if (!isRecord(value)) return slots;
  for (const id of Object.keys(slots) as DecisionSlotId[]) {
    const raw = value[id];
    if (!isRecord(raw)) continue;
    slots[id] = {
      // Judgments are always on. Old backups stored `enabled: false`; forcing
      // it here makes those snapshots use the new behaviour on next launch.
      enabled: true,
      mode: raw.mode === "local" || raw.mode === "cloud" ? raw.mode : slots[id].mode,
      model: asString(raw.model, slots[id].model).trim(),
      format: asDecisionFormat(
        raw.format ?? raw.endpoint_style,
        slots[id].format,
      ),
      endpointUrl: asString(raw.endpointUrl, slots[id].endpointUrl).trim(),
    };
  }
  return slots;
}

function coerceFonts(value: unknown): FontInfo[] {
  if (!Array.isArray(value)) return [];
  const fonts: FontInfo[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const family = asString(item.family, "");
    if (!family) continue;
    fonts.push({
      family,
      style: asString(item.style, "Regular"),
      path: asString(item.path, ""),
      format: asString(item.format, "ttf"),
    });
  }
  return fonts;
}

function coerceSettingsData(raw: unknown): SettingsData {
  if (!isRecord(raw)) return structuredClone(DEFAULT_DATA);

  const cloud = isRecord(raw.cloud) ? raw.cloud : {};
  const ollama = isRecord(raw.ollama) ? raw.ollama : {};
  const cloudStt = isRecord(raw.cloudStt) ? raw.cloudStt : {};
  const whisper = isRecord(raw.whisper) ? raw.whisper : {};
  const editor = isRecord(raw.editor) ? raw.editor : {};
  const storage = isRecord(raw.storage) ? raw.storage : {};

  return {
    transcriptionMode: asMode(raw.transcriptionMode, DEFAULT_DATA.transcriptionMode),
    analysisMode: asMode(raw.analysisMode, DEFAULT_DATA.analysisMode),
    uiLanguage: raw.uiLanguage === "th" ? "th" : "en",
    cloud: {
      baseUrl: asString(cloud.baseUrl, DEFAULT_DATA.cloud.baseUrl),
      apiKey: asString(cloud.apiKey, DEFAULT_DATA.cloud.apiKey),
      // v2 snapshots stored two purpose-specific models; both collapse into
      // the single shared cloud model.
      model: asString(
        cloud.model,
        asString(cloud.reasoningModel, asString(cloud.fastTextModel, DEFAULT_DATA.cloud.model)),
      ),
      timeout: Math.max(1, asNumber(cloud.timeout, DEFAULT_DATA.cloud.timeout)),
    },
    ollama: {
      baseUrl: asString(ollama.baseUrl, DEFAULT_DATA.ollama.baseUrl),
      model: asString(ollama.model, DEFAULT_DATA.ollama.model),
    },
    // Optional dedicated speech service. Old snapshots either have no fields
    // (empty = "use the AI connection") or still carry a pre-2026-11 STT
    // connection, which is restored here rather than silently discarded.
    cloudStt: {
      baseUrl: asString(cloudStt.baseUrl, DEFAULT_DATA.cloudStt.baseUrl),
      apiKey: asString(cloudStt.apiKey, DEFAULT_DATA.cloudStt.apiKey),
      model: asString(cloudStt.model, DEFAULT_DATA.cloudStt.model),
      arabicModel: asString(cloudStt.arabicModel, DEFAULT_DATA.cloudStt.arabicModel),
    },
    whisper: {
      model: asString(whisper.model, DEFAULT_DATA.whisper.model),
      computeType: asCompute(whisper.computeType, DEFAULT_DATA.whisper.computeType),
      autoUnload: asBoolean(whisper.autoUnload, DEFAULT_DATA.whisper.autoUnload),
    },
    decisionSlots: coerceDecisionSlots(raw.decisionSlots),
    arabic: coerceArabic(raw.arabic, DEFAULT_DATA.arabic),
    thai: coerceThai(raw.thai, DEFAULT_DATA.thai),
    presets: coercePresets(raw.presets, DEFAULT_DATA.presets),
    activePresetId: typeof raw.activePresetId === "string" ? raw.activePresetId : null,
    promptPresets: coercePromptPresets(raw.promptPresets, DEFAULT_DATA.promptPresets),
    glossary: coerceGlossary(raw.glossary, DEFAULT_DATA.glossary),
    editor: {
      cutBufferSeconds: asRangedNumber(
        editor.cutBufferSeconds,
        DEFAULT_DATA.editor.cutBufferSeconds,
        "cutBufferSeconds",
      ),
      autoPad: asBoolean(editor.autoPad, DEFAULT_DATA.editor.autoPad),
      edgeButtonStepSeconds: asRangedNumber(
        editor.edgeButtonStepSeconds,
        DEFAULT_DATA.editor.edgeButtonStepSeconds,
        "edgeButtonStepSeconds",
      ),
      edgeKeyStepSeconds: asRangedNumber(
        editor.edgeKeyStepSeconds,
        DEFAULT_DATA.editor.edgeKeyStepSeconds,
        "edgeKeyStepSeconds",
      ),
      edgeShareStep: asBoolean(editor.edgeShareStep, DEFAULT_DATA.editor.edgeShareStep),
      filenameTemplate: asString(editor.filenameTemplate, DEFAULT_DATA.editor.filenameTemplate),
      maxCharsPerLine: asRangedNumber(
        editor.maxCharsPerLine,
        DEFAULT_DATA.editor.maxCharsPerLine,
        "maxCharsPerLine",
      ),
      subtitleMaxLines: editor.subtitleMaxLines === 1 ? 1 : 2,
      resolution: asResolution(editor.resolution, DEFAULT_DATA.editor.resolution),
      framing: asFraming(editor.framing, DEFAULT_DATA.editor.framing),
      useNvenc: asBoolean(editor.useNvenc, DEFAULT_DATA.editor.useNvenc),
      exportSrt: asBoolean(editor.exportSrt, DEFAULT_DATA.editor.exportSrt),
      language: asString(editor.language, DEFAULT_DATA.editor.language),
    },
    storage: {
      autosaveIntervalMs: asRangedNumber(
        storage.autosaveIntervalMs,
        DEFAULT_DATA.storage.autosaveIntervalMs,
        "autosaveIntervalMs",
      ),
      projectFolder: asString(storage.projectFolder, DEFAULT_DATA.storage.projectFolder),
    },
    importedFonts: coerceFonts(raw.importedFonts),
    fontsDir: typeof raw.fontsDir === "string" ? raw.fontsDir : null,
  };
}

function pickSettingsData(state: SettingsState): SettingsData {
  return {
    transcriptionMode: state.transcriptionMode,
    analysisMode: state.analysisMode,
    uiLanguage: state.uiLanguage,
    cloud: state.cloud,
    ollama: state.ollama,
    cloudStt: state.cloudStt,
    whisper: state.whisper,
    decisionSlots: state.decisionSlots,
    arabic: state.arabic,
    thai: state.thai,
    presets: state.presets,
    activePresetId: state.activePresetId,
    promptPresets: state.promptPresets,
    glossary: state.glossary,
    editor: state.editor,
    storage: state.storage,
    importedFonts: state.importedFonts,
    fontsDir: state.fontsDir,
  };
}

/* -------------------------------------------------------------------------- */
/* Store                                                                       */
/* -------------------------------------------------------------------------- */

let healthRequestInFlight = false;
let activeHealthUrl: string | null = null;
let pendingHealthRecheck = false;
let pendingHealthForce = false;
let pendingHealthRestart = false;
let lastReadyGeneration: number | null = null;
let cloudKeyTouched = false;
let cloudSttKeyTouched = false;
let secretsHydrated = false;

captureLegacyPlaintextKeysOnce();

let secretPersistTimer: number | null = null;
const SECRET_PERSIST_DEBOUNCE_MS = 250;

function clearSecretPersistTimer(): void {
  if (secretPersistTimer !== null) {
    window.clearTimeout(secretPersistTimer);
    secretPersistTimer = null;
  }
}

function queueSecretPersist(
  cloudApiKey: string,
  cloudSttApiKey: string,
  immediate = false,
): void {
  if (!isDesktopRuntime() || !secretsHydrated) return;
  clearSecretPersistTimer();
  if (immediate) {
    void persistDesktopSecrets(cloudApiKey, cloudSttApiKey);
    return;
  }
  secretPersistTimer = window.setTimeout(() => {
    secretPersistTimer = null;
    void persistDesktopSecrets(cloudApiKey, cloudSttApiKey);
  }, SECRET_PERSIST_DEBOUNCE_MS);
}

/* A freshly spawned sidecar needs a few seconds to import before its loopback
   socket accepts connections, and the first launch after install can be slower
   while Windows scans the onedir files. The first /health verdict is given a
   bounded retry window while the UI stays "checking" (so the startup gate keeps
   the splash up). Without this, a cold start flashes a false "Engine not
   responding" that self-heals on the next 15 s poll with no user action. */
const BOOT_GRACE_MS = 45_000;
const READY_GRACE_MS = 15_000;
const BOOT_RETRY_MS = 1_500;
let bootRetryDeadline = 0;
let bootRetryTimer: number | null = null;

function clearBootRetryTimer(): void {
  if (bootRetryTimer !== null) {
    window.clearTimeout(bootRetryTimer);
    bootRetryTimer = null;
  }
}

function isStoppedShellPhase(phase: SidecarShellStatus["phase"]): boolean {
  return phase === "exited" || phase === "timeout" || phase === "spawn_error";
}

/** Delete an imported font file from disk in the desktop shell (best effort). */
export function deleteImportedFontFile(filePath: string): void {
  if (!filePath || !isDesktopRuntime()) return;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("delete_imported_font", { filePath }))
    .catch(() => {
      /* Older shells or missing files are ignored. */
    });
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => ({
      ...structuredClone(DEFAULT_DATA),
      sidecar: { ...INITIAL_SIDECAR },

      setTranscriptionMode: (mode) => set({ transcriptionMode: mode }),
      setAnalysisMode: (mode) => set({ analysisMode: mode }),
      setUiLanguage: (language) => set({ uiLanguage: language }),

      updateCloud: (patch) => {
        if (patch.apiKey !== undefined) cloudKeyTouched = true;
        const normalizedPatch =
          patch.timeout !== undefined
            ? {
                ...patch,
                timeout: Math.max(
                  1,
                  Number.isFinite(patch.timeout) ? patch.timeout : DEFAULT_DATA.cloud.timeout,
                ),
              }
            : patch;
        set((state) => ({ cloud: { ...state.cloud, ...normalizedPatch } }));
        if (patch.apiKey !== undefined) {
          const { cloud, cloudStt } = get();
          queueSecretPersist(cloud.apiKey, cloudStt.apiKey);
        }
      },
      updateOllama: (patch) => set((state) => ({ ollama: { ...state.ollama, ...patch } })),
      updateCloudStt: (patch) => {
        if (patch.apiKey !== undefined) cloudSttKeyTouched = true;
        set((state) => ({ cloudStt: { ...state.cloudStt, ...patch } }));
        if (patch.apiKey !== undefined) {
          const { cloud, cloudStt } = get();
          queueSecretPersist(cloud.apiKey, cloudStt.apiKey);
        }
      },
      updateWhisper: (patch) => set((state) => ({ whisper: { ...state.whisper, ...patch } })),
      updateDecisionSlot: (slot, patch) =>
        set((state) => ({
          decisionSlots: {
            ...state.decisionSlots,
            [slot]: { ...state.decisionSlots[slot], ...patch },
          },
        })),
      updateArabic: (patch) => set((state) => ({ arabic: { ...state.arabic, ...patch } })),
      updateThai: (patch) => set((state) => ({ thai: { ...state.thai, ...patch } })),
      updateEditor: (patch) => set((state) => ({ editor: { ...state.editor, ...patch } })),
      updateStorage: (patch) => set((state) => ({ storage: { ...state.storage, ...patch } })),

      setImportedFonts: (fonts, fontsDir) =>
        set((state) => {
          const merged = new Map(
            state.importedFonts.map((font) => [`${font.family}::${font.style}`, font]),
          );
          for (const font of fonts) merged.set(`${font.family}::${font.style}`, font);
          return {
            importedFonts: [...merged.values()].sort((a, b) =>
              a.family.localeCompare(b.family),
            ),
            fontsDir: fontsDir ?? state.fontsDir,
          };
        }),

      removeImportedFont: (key, options) => {
        const removed = get().importedFonts.find(
          (font) => `${font.family}::${font.style}` === key,
        );
        unloadImportedFont(key);
        set((state) => ({
          importedFonts: state.importedFonts.filter(
            (font) => `${font.family}::${font.style}` !== key,
          ),
        }));
        if (options?.deleteFile !== false && removed?.path) {
          deleteImportedFontFile(removed.path);
        }
      },

      createPreset: (name, styles) => {
        const id = crypto.randomUUID();
        const current = get();
        const arabic = styles?.arabic ?? current.arabic;
        const thai = styles?.thai ?? current.thai;
        set({
          presets: [...current.presets, { id, name: name.trim() || "Untitled preset", arabic, thai }],
          activePresetId: id,
        });
        return id;
      },
      renamePreset: (id, name) =>
        set((state) => ({
          presets: state.presets.map((item) =>
            item.id === id ? { ...item, name: name.trim() || item.name } : item,
          ),
        })),
      deletePreset: (id) =>
        set((state) => ({
          presets: state.presets.filter((item) => item.id !== id),
          activePresetId: state.activePresetId === id ? null : state.activePresetId,
        })),
      applyPreset: (id) =>
        set((state) => {
          const found = state.presets.find((item) => item.id === id);
          if (!found) return {};
          return {
            arabic: { ...found.arabic },
            thai: { ...found.thai },
            activePresetId: id,
          };
        }),
      updatePreset: (id, styles) =>
        set((state) => {
          if (!state.presets.some((item) => item.id === id)) return {};
          const arabic = styles?.arabic ?? state.arabic;
          const thai = styles?.thai ?? state.thai;
          return {
            presets: state.presets.map((item) =>
              item.id === id ? { ...item, arabic: { ...arabic }, thai: { ...thai } } : item,
            ),
            activePresetId: id,
          };
        }),

      addPromptPreset: (preset) => {
        const id = crypto.randomUUID();
        set((state) => ({
          promptPresets: [...state.promptPresets, { ...preset, id }],
        }));
        return id;
      },
      updatePromptPreset: (id, patch) =>
        set((state) => ({
          promptPresets: state.promptPresets.map((item) =>
            item.id === id ? { ...item, ...patch } : item,
          ),
        })),
      deletePromptPreset: (id) =>
        set((state) => ({
          promptPresets: state.promptPresets.filter((item) => item.id !== id),
        })),

      addGlossaryEntry: () =>
        set((state) => ({
          glossary: [
            ...state.glossary,
            { id: crypto.randomUUID(), find: "", replace: "", enabled: true },
          ],
        })),
      updateGlossaryEntry: (id, patch) =>
        set((state) => ({
          glossary: state.glossary.map((entry) =>
            entry.id === id ? { ...entry, ...patch } : entry,
          ),
        })),
      removeGlossaryEntry: (id) =>
        set((state) => ({ glossary: state.glossary.filter((entry) => entry.id !== id) })),

      exportSettings: (options) => {
        const data = pickSettingsData(get());
        const includeApiKeys = options?.includeApiKeys === true;
        const settings = includeApiKeys
          ? data
          : {
              ...data,
              cloud: { ...data.cloud, apiKey: "" },
              cloudStt: { ...data.cloudStt, apiKey: "" },
            };
        return JSON.stringify(
          {
            format: SETTINGS_FORMAT,
            version: 1,
            exportedAt: new Date().toISOString(),
            settings,
          },
          null,
          2,
        );
      },

      importSettings: (text) => {
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          return { ok: false, error: "This file is not valid JSON." };
        }
        if (!isRecord(payload) || payload.format !== SETTINGS_FORMAT || !isRecord(payload.settings)) {
          return { ok: false, error: "This is not a Tafseer Clipper settings backup." };
        }
        const data = coerceSettingsData(payload.settings);
        cloudKeyTouched = true;
        cloudSttKeyTouched = true;
        set({ ...data });
        queueSecretPersist(data.cloud.apiKey, data.cloudStt.apiKey, true);
        return { ok: true };
      },

      resetSettings: () => {
        cloudKeyTouched = true;
        cloudSttKeyTouched = true;
        unloadAllImportedFonts();
        set({ ...structuredClone(DEFAULT_DATA) });
        queueSecretPersist("", "", true);
      },

      syncShellSidecarStatus: (shell) => {
        if (!shell) {
          const status = get().sidecar.status;
          if (!healthRequestInFlight && (status === "unknown" || status === "checking")) {
            void get().refreshHealth();
          }
          return;
        }

        if (shell.phase === "starting") {
          clearBootRetryTimer();
          bootRetryDeadline = 0;
          set((state) => ({
            sidecar: {
              ...state.sidecar,
              status: "checking",
              health: null,
              error: null,
            },
          }));
          return;
        }

        if (shell.phase === "ready") {
          clearBootRetryTimer();
          if (
            lastReadyGeneration === shell.generation &&
            get().sidecar.status === "online" &&
            get().sidecar.health !== null
          ) {
            return;
          }
          lastReadyGeneration = shell.generation;
          bootRetryDeadline = Date.now() + READY_GRACE_MS;
          if (healthRequestInFlight) {
            if (activeHealthUrl !== shell.url) {
              pendingHealthRecheck = true;
              pendingHealthForce = true;
            }
            return;
          }
          void get().refreshHealth({ force: true });
          return;
        }

        if (shell.phase === "missing") {
          if (get().sidecar.status === "online" && get().sidecar.health !== null) {
            return;
          }
          void get().refreshHealth();
          return;
        }

        clearBootRetryTimer();
        bootRetryDeadline = 0;
        set({
          sidecar: {
            status: "offline",
            health: null,
            error: shell.error ?? "The processing engine could not start.",
            checkedAt: Date.now(),
          },
        });
      },

      refreshHealth: async (options) => {
        if (healthRequestInFlight) {
          if (options?.restartIfStopped) {
            pendingHealthRecheck = true;
            pendingHealthRestart = true;
            pendingHealthForce = pendingHealthForce || options.force === true;
          } else if (options?.force) {
            pendingHealthRecheck = true;
            pendingHealthForce = true;
          }
          return;
        }
        healthRequestInFlight = true;
        let requestedUrl: string | null = null;
        try {
          let shell = getSidecarShellStatus();
          if (options?.restartIfStopped === true && isDesktopRuntime()) {
            const liveShell = await fetchSidecarShellStatus();
            if (liveShell) shell = liveShell;
            if (
              shell &&
              (isStoppedShellPhase(shell.phase) ||
                (shell.phase === "missing" && get().sidecar.status === "offline"))
            ) {
              set((state) => ({
                sidecar: { ...state.sidecar, status: "checking", error: null },
              }));
              const restarted = await restartDesktopSidecar();
              if (restarted) {
                shell = restarted;
                if (restarted.phase === "starting") {
                  clearBootRetryTimer();
                  bootRetryDeadline = 0;
                  set((state) => ({
                    sidecar: {
                      ...state.sidecar,
                      status: "checking",
                      health: null,
                      error: null,
                    },
                  }));
                  return;
                }
                if (isStoppedShellPhase(restarted.phase)) {
                  clearBootRetryTimer();
                  bootRetryDeadline = 0;
                  set({
                    sidecar: {
                      status: "offline",
                      health: null,
                      error: restarted.error ?? "The processing engine could not start.",
                      checkedAt: Date.now(),
                    },
                  });
                  return;
                }
              }
            }
          }

          if (shell?.phase === "starting" || (!shell && isSidecarBootPending())) {
            set((state) => ({
              sidecar: {
                ...state.sidecar,
                status: "checking",
                health: null,
                error: null,
              },
            }));
            return;
          }

          if (shell && isStoppedShellPhase(shell.phase)) {
            clearBootRetryTimer();
            bootRetryDeadline = 0;
            set({
              sidecar: {
                status: "offline",
                health: null,
                error: shell.error ?? "The processing engine is not running.",
                checkedAt: Date.now(),
              },
            });
            return;
          }

          // Only the very first verdict (no health ever received) gets the boot
          // grace period. Once we have answered once, an offline verdict is real.
          const isStartup = get().sidecar.health === null && get().sidecar.checkedAt === null;
          if (isStartup && bootRetryDeadline === 0) {
            bootRetryDeadline = Date.now() + BOOT_GRACE_MS;
          }
          // A background poll (every 15 s) must not repaint the status LED as
          // "checking" — that made the header dot flicker amber once per tick.
          const background = options?.background === true && get().sidecar.health !== null;
          if (!background) {
            set((state) => ({ sidecar: { ...state.sidecar, status: "checking" } }));
          }

          requestedUrl = getSidecarUrl();
          activeHealthUrl = requestedUrl;

          // "Check again" must actually bypass the sidecar's provider cache, and
          // the probe must use the Ollama address saved in Settings — otherwise
          // a non-default port is reported as "not found".
          const health = await getHealth(undefined, {
            refresh: options?.force === true,
            ollamaBaseUrl: get().ollama.baseUrl,
          });
          // Guard against a stale response landing after a sidecar restart or URL change.
          const latestShell = getSidecarShellStatus();
          if (latestShell?.phase === "starting") {
            return;
          }
          if (latestShell && isStoppedShellPhase(latestShell.phase)) {
            clearBootRetryTimer();
            bootRetryDeadline = 0;
            set({
              sidecar: {
                status: "offline",
                health: null,
                error: latestShell.error ?? "The processing engine could not start.",
                checkedAt: Date.now(),
              },
            });
            return;
          }
          if (requestedUrl !== null && getSidecarUrl() !== requestedUrl) {
            pendingHealthRecheck = true;
            pendingHealthForce = true;
            return;
          }
          bootRetryDeadline = 0;
          clearBootRetryTimer();
          set({
            sidecar: {
              status: "online",
              health,
              error: null,
              checkedAt: Date.now(),
            },
          });
        } catch (error) {
          // If the shell pushed a new URL or marked the sidecar failed while
          // this request was in flight, let the newer shell verdict stand.
          const latestShell = getSidecarShellStatus();
          if (latestShell?.phase === "starting") {
            return;
          }
          if (latestShell && isStoppedShellPhase(latestShell.phase)) {
            clearBootRetryTimer();
            bootRetryDeadline = 0;
            set({
              sidecar: {
                status: "offline",
                health: null,
                error: latestShell.error ?? "The processing engine could not start.",
                checkedAt: Date.now(),
              },
            });
            return;
          }
          if (requestedUrl !== null && getSidecarUrl() !== requestedUrl) {
            pendingHealthRecheck = true;
            pendingHealthForce = true;
            return;
          }

          const isStartup = get().sidecar.health === null && get().sidecar.checkedAt === null;
          // Cold start: the sidecar is probably still starting up. Keep the
          // startup gate closed and retry shortly instead of publishing a
          // terminal "offline" that would self-heal seconds later anyway.
          if ((isStartup || bootRetryDeadline > 0) && Date.now() < bootRetryDeadline) {
            if (bootRetryTimer === null) {
              bootRetryTimer = window.setTimeout(() => {
                bootRetryTimer = null;
                void get().refreshHealth({ force: options?.force === true });
              }, BOOT_RETRY_MS);
            }
            return;
          }
          bootRetryDeadline = 0;
          set({
            sidecar: {
              status: "offline",
              health: null,
              error: error instanceof Error ? error.message : String(error),
              checkedAt: Date.now(),
            },
          });
        } finally {
          healthRequestInFlight = false;
          activeHealthUrl = null;
          if (pendingHealthRecheck) {
            const nextForce = pendingHealthForce;
            const nextRestart = pendingHealthRestart;
            pendingHealthRecheck = false;
            pendingHealthForce = false;
            pendingHealthRestart = false;
            void get().refreshHealth({ force: nextForce, restartIfStopped: nextRestart });
          }
        }
      },
    }),
    {
      name: STORAGE_KEY,
      // v2 keeps persisted configuration alive across schema bumps instead of
      // letting zustand discard it (which silently wiped API keys, glossary,
      // fonts and presets). `migrate` re-runs the same coercion the merge does.
      version: 2,
      migrate: (persisted) => coerceSettingsData(persisted),
      partialize: (state) => {
        const data = pickSettingsData(state);
        if (!isDesktopRuntime()) return data;
        // Desktop stores plaintext secrets only in memory and seals them in
        // `tafseer.secrets.v1` via Windows DPAPI.
        return {
          ...data,
          cloud: { ...data.cloud, apiKey: "" },
          cloudStt: { ...data.cloudStt, apiKey: "" },
        };
      },
      merge: (persisted, current) => ({
        ...current,
        ...coerceSettingsData(persisted),
        sidecar: current.sidecar,
      }),
    },
  ),
);

/**
 * The global editorial settings, in the shape a new session captures. Read at
 * the moment a session is created; afterwards the session keeps its own copy.
 */
export function globalConfigSource(): GlobalConfigSource {
  const state = useSettingsStore.getState();
  return {
    arabic: { ...state.arabic },
    thai: { ...state.thai },
    cutBufferSeconds: state.editor.cutBufferSeconds,
    autoPad: state.editor.autoPad,
    maxCharsPerLine: state.editor.maxCharsPerLine,
    subtitleMaxLines: state.editor.subtitleMaxLines,
    language: state.editor.language,
    glossary: state.glossary.map((entry) => ({ ...entry })),
    stylePresetId: state.activePresetId,
  };
}

/** Unseal DPAPI-backed desktop API keys on startup without clobbering edits. */
export async function hydrateDesktopSettingsSecrets(): Promise<void> {
  if (!isDesktopRuntime()) return;
  const { secrets } = await loadDesktopSecrets();
  const state = useSettingsStore.getState();
  const nextCloudKey = cloudKeyTouched ? state.cloud.apiKey : secrets.cloudApiKey || state.cloud.apiKey;
  const nextSttKey = cloudSttKeyTouched
    ? state.cloudStt.apiKey
    : secrets.cloudSttApiKey || state.cloudStt.apiKey;

  if (nextCloudKey !== state.cloud.apiKey || nextSttKey !== state.cloudStt.apiKey) {
    useSettingsStore.setState((current) => ({
      cloud: cloudKeyTouched ? current.cloud : { ...current.cloud, apiKey: nextCloudKey },
      cloudStt: cloudSttKeyTouched
        ? current.cloudStt
        : { ...current.cloudStt, apiKey: nextSttKey },
    }));
  }

  if (cloudKeyTouched || cloudSttKeyTouched) {
    clearSecretPersistTimer();
    await persistDesktopSecrets(nextCloudKey, nextSttKey);
  }
  secretsHydrated = true;
}
