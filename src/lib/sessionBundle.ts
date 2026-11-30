/**
 * Session bundles: moving one lecture to another machine.
 *
 * A bundle is a `.tafseer.zip` holding the session's own files (the gate, the
 * transcript, the waveform envelope and the session's media) plus the imported
 * font files the session's styles reference. The fonts matter: without them
 * the other machine renders the same subtitles in a different face.
 *
 * Importing always creates a *new* session, so importing the same bundle
 * twice never overwrites the first import.
 */

import { invoke } from "@tauri-apps/api/core";

import { registerFontsOnDisk, type FontInfo } from "@/lib/api";
import { isDesktopRuntime } from "@/lib/projectFile";
import type { ProjectData } from "@/lib/projectTypes";

/** What an import brought in. */
export interface ImportedBundle {
  /** The new session's id. */
  sessionId: string;
  /** The session's display name. */
  name: string;
  /** The font files that were installed. */
  fonts: string[];
  /** The session files the bundle carried. */
  files: string[];
}

/**
 * The font files a session's styles reference.
 *
 * The fonts are matched by the family name the session uses, so a session
 * rendered with a custom face carries that face with it. Built-in fonts are
 * not included: the other machine already has them.
 */
export function fontFilesForSession(
  project: ProjectData | null,
  importedFonts: FontInfo[],
): string[] {
  if (!project) return [];
  const families = new Set<string>();
  const config = project.config;
  if (config) {
    if (config.arabic?.fontFamily) families.add(config.arabic.fontFamily);
    if (config.thai?.fontFamily) families.add(config.thai.fontFamily);
  }
  if (families.size === 0) return [];
  return importedFonts
    .filter((font) => families.has(font.family) && font.path)
    .map((font) => font.path);
}

/** Write a bundle of the open session. Returns the file it was written to. */
export async function exportSessionBundle(
  project: ProjectData,
  importedFonts: FontInfo[],
  targetPath: string,
): Promise<void> {
  await invoke("export_session_bundle", {
    sessionId: project.id,
    targetPath,
    sessionName: project.name,
    fontPaths: fontFilesForSession(project, importedFonts),
  });
}

/** Read a bundle and install it as a new session. */
export async function importSessionBundle(sourcePath: string): Promise<ImportedBundle> {
  const result = await invoke<{
    sessionId: string;
    name: string;
    fonts: string[];
    files: string[];
  }>("import_session_bundle", { sourcePath });
  return {
    sessionId: result.sessionId,
    name: result.name,
    fonts: result.fonts ?? [],
    files: result.files ?? [],
  };
}

/**
 * Register fonts that came with a bundle.
 *
 * The files are already in the app's font folder; the engine still has to
 * learn their family names, which only it can read out of the font itself.
 */
export async function registerBundleFonts(fontPaths: string[]): Promise<FontInfo[]> {
  if (fontPaths.length === 0) return [];
  const response = await registerFontsOnDisk(fontPaths);
  return response.fonts ?? [];
}

/** The file extension a bundle uses. */
export const BUNDLE_EXTENSION = "tafseer.zip";

/** Whether the runtime can write bundles. */
export function canExportBundles(): boolean {
  return isDesktopRuntime();
}
