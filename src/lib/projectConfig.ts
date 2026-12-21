/**
 * Per-session editorial settings ("config").
 *
 * A session captures the styles, line rules, cut buffer and glossary that were
 * active when it was created. After that, the global defaults never change the
 * session again: changing a global setting only affects sessions created from
 * then on. This is what makes a saved session reproducible — reopening it
 * previews and renders exactly as it was left.
 *
 * Pure functions only, so the rules are unit-testable without a store.
 */

import {
  DEFAULT_ARABIC_STYLE,
  DEFAULT_AUTO_PAD,
  DEFAULT_CUT_BUFFER_SECONDS,
  DEFAULT_EDITOR_LANGUAGE,
  DEFAULT_MAX_CHARS_PER_LINE,
  DEFAULT_SUBTITLE_MAX_LINES,
  DEFAULT_THAI_STYLE,
} from "./projectDefaults";
import { coerceToRange, NUMERIC_LIMITS } from "./settingsLimits";
import type { ProjectConfig, ProjectData, ProjectStyle } from "./projectTypes";

/**
 * The values a session follows when it has no settings block of its own (every
 * session saved before the snapshot existed). These are the shipped defaults,
 * not the user's current globals: the file layer cannot read the store.
 */
export function defaultProjectConfig(): ProjectConfig {
  return {
    arabic: { ...DEFAULT_ARABIC_STYLE },
    thai: { ...DEFAULT_THAI_STYLE },
    cutBufferSeconds: DEFAULT_CUT_BUFFER_SECONDS,
    autoPad: DEFAULT_AUTO_PAD,
    maxCharsPerLine: DEFAULT_MAX_CHARS_PER_LINE,
    subtitleMaxLines: DEFAULT_SUBTITLE_MAX_LINES,
    language: DEFAULT_EDITOR_LANGUAGE,
    glossary: [],
  };
}

/** The global values a new session copies. */
export interface GlobalConfigSource {
  arabic: ProjectStyle & { lineHeightPad: number };
  thai: ProjectStyle;
  cutBufferSeconds: number;
  autoPad: boolean;
  maxCharsPerLine: number;
  subtitleMaxLines: 1 | 2;
  language: string;
  glossary: Array<{ id: string; find: string; replace: string; enabled: boolean }>;
  stylePresetId?: string | null;
}

/** Copy the globals into a session's own snapshot. */
export function seedProjectConfig(source: GlobalConfigSource): ProjectConfig {
  return {
    arabic: { ...source.arabic },
    thai: { ...source.thai },
    cutBufferSeconds: source.cutBufferSeconds,
    autoPad: source.autoPad,
    maxCharsPerLine: source.maxCharsPerLine,
    subtitleMaxLines: source.subtitleMaxLines,
    language: source.language,
    glossary: source.glossary.map((entry) => ({ ...entry })),
    ...(source.stylePresetId !== undefined ? { stylePresetId: source.stylePresetId } : {}),
  };
}

/**
 * The config a session actually uses. A session saved before the snapshot
 * existed has none, so it follows the globals — the old behavior.
 */
export function resolveProjectConfig(
  project: Pick<ProjectData, "config"> | null | undefined,
  fallback: ProjectConfig,
): ProjectConfig {
  return project?.config ?? fallback;
}

/**
 * The globals in the shape a session captures. The caller supplies them so
 * this module stays free of store imports.
 */
export interface GlobalSettingsLike {
  arabic: ProjectStyle & { lineHeightPad: number };
  thai: ProjectStyle;
  editor: {
    cutBufferSeconds: number;
    autoPad: boolean;
    maxCharsPerLine: number;
    subtitleMaxLines: 1 | 2;
    language: string;
  };
  glossary: Array<{ id: string; find: string; replace: string; enabled: boolean }>;
}

/** The globals a session without its own snapshot follows. */
export function globalConfigFrom(settings: GlobalSettingsLike): ProjectConfig {
  return {
    arabic: { ...settings.arabic },
    thai: { ...settings.thai },
    cutBufferSeconds: settings.editor.cutBufferSeconds,
    autoPad: settings.editor.autoPad,
    maxCharsPerLine: settings.editor.maxCharsPerLine,
    subtitleMaxLines: settings.editor.subtitleMaxLines,
    language: settings.editor.language,
    glossary: settings.glossary.map((entry) => ({
      id: entry.id,
      find: entry.find,
      replace: entry.replace,
      enabled: entry.enabled !== false,
    })),
  };
}

/** The settings a session uses, given the current globals. */
export function resolveSessionConfig(
  project: Pick<ProjectData, "config"> | null | undefined,
  settings: GlobalSettingsLike,
): ProjectConfig {
  return project?.config ?? globalConfigFrom(settings);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function hexColor(value: unknown, fallback: string): string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value.trim())
    ? value.trim().toUpperCase()
    : fallback;
}

function normalizeStyle(raw: unknown, fallback: ProjectStyle, isArabic: boolean): ProjectStyle {
  if (!isRecord(raw)) return { ...fallback };
  const fontSizeLimit = isArabic ? NUMERIC_LIMITS.arabicFontSize : NUMERIC_LIMITS.thaiFontSize;
  const outlineLimit = isArabic
    ? NUMERIC_LIMITS.arabicOutlineWidth
    : NUMERIC_LIMITS.thaiOutlineWidth;
  return {
    fontFamily: str(raw.fontFamily, fallback.fontFamily),
    fontSize: coerceToRange(num(raw.fontSize, fallback.fontSize), fallback.fontSize, fontSizeLimit),
    color: hexColor(raw.color, fallback.color),
    outlineWidth: coerceToRange(
      num(raw.outlineWidth, fallback.outlineWidth),
      fallback.outlineWidth,
      outlineLimit,
    ),
    outlineColor: hexColor(raw.outlineColor, fallback.outlineColor),
    boxOpacity: coerceToRange(
      num(raw.boxOpacity, fallback.boxOpacity),
      fallback.boxOpacity,
      NUMERIC_LIMITS.boxOpacity,
    ),
    bold: typeof raw.bold === "boolean" ? raw.bold : fallback.bold,
    verticalOffset: coerceToRange(
      num(raw.verticalOffset, fallback.verticalOffset),
      fallback.verticalOffset,
      NUMERIC_LIMITS.verticalOffset,
    ),
    ...(typeof raw.lineHeightPad === "number" && Number.isFinite(raw.lineHeightPad)
      ? {
          lineHeightPad: coerceToRange(
            raw.lineHeightPad,
            fallback.lineHeightPad ?? 1.2,
            NUMERIC_LIMITS.arabicLineHeightPad,
          ),
        }
      : fallback.lineHeightPad !== undefined
        ? { lineHeightPad: fallback.lineHeightPad }
        : {}),
  };
}

/** The Arabic style always carries a line-height multiplier. */
function normalizeArabicStyle(
  raw: unknown,
  fallback: ProjectStyle & { lineHeightPad: number },
): ProjectStyle & { lineHeightPad: number } {
  const style = normalizeStyle(raw, fallback, true);
  return { ...style, lineHeightPad: style.lineHeightPad ?? fallback.lineHeightPad };
}

/**
 * Read a config out of a saved file. A malformed block is dropped rather than
 * half-applied: the session then follows the globals, which is the old
 * behavior and always renders.
 */
export function normalizeProjectConfig(
  raw: unknown,
  fallback: ProjectConfig,
): ProjectConfig | null {
  if (!isRecord(raw)) return null;
  const glossary: Array<{ id: string; find: string; replace: string; enabled: boolean }> = [];
  if (Array.isArray(raw.glossary)) {
    for (const [index, entry] of raw.glossary.entries()) {
      if (!isRecord(entry)) continue;
      const find = str(entry.find, "");
      const replace = str(entry.replace, "");
      glossary.push({
        id: str(entry.id, `glossary-${index}`),
        find,
        replace,
        enabled: entry.enabled !== false,
      });
    }
  }
  return {
    arabic: normalizeArabicStyle(raw.arabic, fallback.arabic),
    thai: normalizeStyle(raw.thai, fallback.thai, false),
    cutBufferSeconds: coerceToRange(
      num(raw.cutBufferSeconds, fallback.cutBufferSeconds),
      fallback.cutBufferSeconds,
      NUMERIC_LIMITS.cutBufferSeconds,
    ),
    autoPad: typeof raw.autoPad === "boolean" ? raw.autoPad : fallback.autoPad,
    maxCharsPerLine: coerceToRange(
      num(raw.maxCharsPerLine, fallback.maxCharsPerLine),
      fallback.maxCharsPerLine,
      NUMERIC_LIMITS.maxCharsPerLine,
    ),
    subtitleMaxLines: raw.subtitleMaxLines === 1 ? 1 : 2,
    language: str(raw.language, fallback.language),
    glossary,
    ...(typeof raw.stylePresetId === "string" ? { stylePresetId: raw.stylePresetId } : {}),
    ...(raw.resolutionLocked === true ? { resolutionLocked: true } : {}),
  };
}

/** The glossary of a session, as the `find -> replace` pairs the sidecar takes. */
export function glossaryPairs(config: ProjectConfig): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const entry of config.glossary) {
    if (!entry.enabled) continue;
    const find = entry.find.trim();
    if (!find) continue;
    pairs[find] = entry.replace;
  }
  return pairs;
}
