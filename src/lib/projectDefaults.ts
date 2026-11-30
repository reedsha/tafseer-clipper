/**
 * Default subtitle styles and editorial limits, shared by the settings store
 * and the file layer.
 *
 * These live outside the settings store on purpose: the `.tafseer` parser has
 * to validate a saved session's settings block without importing the store
 * (the store imports the file layer, so the other direction would be a cycle).
 */

import type { ProjectStyle } from "./projectTypes";

export const DEFAULT_ARABIC_STYLE: ProjectStyle & { lineHeightPad: number } = {
  fontFamily: "Noto Naskh Arabic",
  fontSize: 64,
  color: "#dcb46e",
  outlineWidth: 2,
  outlineColor: "#0b0c0d",
  boxOpacity: 0,
  lineHeightPad: 1.35,
  bold: false,
  verticalOffset: 0,
};

export const DEFAULT_THAI_STYLE: ProjectStyle = {
  fontFamily: "Leelawadee UI",
  fontSize: 44,
  color: "#f4f4f1",
  outlineWidth: 3,
  outlineColor: "#0b0c0d",
  boxOpacity: 0.15,
  bold: false,
  verticalOffset: 0,
};

export const DEFAULT_CUT_BUFFER_SECONDS = 0.3;
export const DEFAULT_AUTO_PAD = true;
export const DEFAULT_MAX_CHARS_PER_LINE = 40;
export const DEFAULT_SUBTITLE_MAX_LINES: 1 | 2 = 2;
export const DEFAULT_EDITOR_LANGUAGE = "th";
