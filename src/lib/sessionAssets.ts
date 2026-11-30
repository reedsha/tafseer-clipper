/**
 * Session-owned media assets.
 *
 * Every insert the editor adds is copied into the session's own `assets/`
 * folder before it enters the store. The project then records a *relative*
 * path (`assets/<name>`), so the session folder is self-contained: it can be
 * copied to another machine and the inserts still resolve.
 *
 * A pasted blob (`blob:` URL) is a page-scoped object that dies with the tab.
 * Storing one would produce a session whose insert cannot be found again, so
 * pasted media is materialized on disk instead.
 */

import { invoke } from "@tauri-apps/api/core";

import { isTauriRuntime } from "./media";
import { sessionFolderPath } from "./projectStorage";
import { isSafeSessionId, joinPath } from "./sessionLayout";

/** A relative path inside the session folder. */
export function isSessionAssetPath(path: string | null | undefined): boolean {
  return typeof path === "string" && /^assets\/[^/\\]+$/.test(path.trim());
}

/**
 * Import bytes into the session's assets folder. Returns the relative path, or
 * `null` when the runtime cannot own files (the browser build).
 */
export async function importSessionAssetBytes(
  sessionId: string,
  bytes: Uint8Array,
  suggestedName: string,
): Promise<string | null> {
  if (!isTauriRuntime() || !isSafeSessionId(sessionId)) return null;
  return invoke<string>("import_session_asset", {
    projectId: sessionId,
    bytes: Array.from(bytes),
    suggestedName,
  });
}

/**
 * Copy a file from disk into the session's assets folder. Returns the relative
 * path, or `null` when the runtime cannot own files.
 */
export async function importSessionAssetFile(
  sessionId: string,
  sourcePath: string,
): Promise<string | null> {
  if (!isTauriRuntime() || !isSafeSessionId(sessionId)) return null;
  return invoke<string>("import_session_asset_file", {
    projectId: sessionId,
    sourcePath,
  });
}

/**
 * Read a picked file into bytes, so it can be imported into the session.
 * Returns `null` when the file cannot be read.
 */
export async function readFileBytes(file: Blob): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Make a picked media file belong to the session.
 *
 * A file on disk is copied into the session's `assets/` folder; a pasted blob
 * is written there from its bytes. The returned path is relative, so it stays
 * valid when the session folder is moved.
 *
 * Returns `null` when the media cannot be owned by the session (the browser
 * build), in which case the caller keeps the original path.
 */
export async function ownSessionAsset(
  sessionId: string | null,
  pick: { path: string; name: string; file?: File },
): Promise<string | null> {
  if (!sessionId || !isTauriRuntime() || !isSafeSessionId(sessionId)) return null;

  // Desktop dialogs, native drops, and Explorer pastes supply a local disk
  // path without a File object; copy it straight into the session's `assets/`.
  const trimmedPath = pick.path.trim();
  const diskPath =
    (pick.file as (File & { path?: string }) | undefined)?.path ??
    (!pick.file && trimmedPath && !/^(blob:|data:|https?:|assets\/)/i.test(trimmedPath)
      ? trimmedPath
      : null);
  if (diskPath) {
    return importSessionAssetFile(sessionId, diskPath);
  }

  if (!pick.file) return null;
  const bytes = await readFileBytes(pick.file);
  if (!bytes) return null;
  return importSessionAssetBytes(sessionId, bytes, pick.name);
}

/**
 * The absolute path of an insert, so the preview and the renderer can open it.
 *
 * A relative path (`assets/<name>`) belongs to the session folder and is
 * resolved against it. An absolute path is already a real file. A `blob:`/`data:`
 * URL only lives for the current browser tab: the desktop app refuses it (it
 * owns files on disk), while the plain-browser build previews it directly.
 */
export async function resolveInsertPath(
  sessionId: string | null,
  path: string | null | undefined,
): Promise<string | null> {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (/^(blob:|data:)/i.test(trimmed)) {
    return isTauriRuntime() ? null : trimmed;
  }
  if (isSessionAssetPath(trimmed)) {
    if (!sessionId) return null;
    const folder = await sessionFolderPath(sessionId);
    if (!folder) return null;
    return joinPath(folder, ...trimmed.split("/"));
  }
  return trimmed;
}
