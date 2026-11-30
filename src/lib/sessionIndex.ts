/**
 * Session index (`projects/index.json`): a rebuildable cache of the session
 * list. Folders are the truth; this file only makes startup instant. Pure
 * functions, no I/O.
 */

import { toRecentProject } from "./projectFile";
import type { ProjectData, RecentProject } from "./projectTypes";
import { TRASH_RETENTION_MS } from "./sessionLayout";

export const INDEX_VERSION = 1;

export interface SessionIndexEntry extends RecentProject {
  /**
   * Gate mtime observed when the entry was read from disk. `null` means "not
   * observed", so the next scan re-reads the gate instead of trusting the entry.
   */
  fileMtime: number | null;
}

export interface SessionIndex {
  version: typeof INDEX_VERSION;
  entries: Record<string, SessionIndexEntry>;
}

export function emptyIndex(): SessionIndex {
  return { version: INDEX_VERSION, entries: {} };
}

export function entryFromProject(project: ProjectData, fileMtime: number | null): SessionIndexEntry {
  return { ...toRecentProject(project), fileMtime };
}

export function recentFromEntry(entry: SessionIndexEntry): RecentProject {
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.mode ? { mode: entry.mode } : {}),
    sourceFileName: entry.sourceFileName,
    step: entry.step,
    duration: entry.duration,
    clipCount: entry.clipCount,
    updatedAt: entry.updatedAt,
    lastActivityAt: entry.lastActivityAt,
  };
}

export function recentsFromIndex(index: SessionIndex): RecentProject[] {
  return Object.values(index.entries)
    .map(recentFromEntry)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Parse an index file; anything malformed returns `null` so it gets rebuilt. */
export function parseIndex(text: string): SessionIndex | null {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(payload) || payload.version !== INDEX_VERSION || !isRecord(payload.entries)) {
    return null;
  }
  const entries: Record<string, SessionIndexEntry> = {};
  for (const [key, value] of Object.entries(payload.entries)) {
    if (!isRecord(value) || typeof value.id !== "string" || value.id !== key) continue;
    if (typeof value.updatedAt !== "number" || typeof value.name !== "string") continue;
    entries[key] = {
      id: value.id,
      name: value.name,
      ...(value.mode === "subtitle-only" ? { mode: "subtitle-only" as const } : {}),
      sourceFileName: typeof value.sourceFileName === "string" ? value.sourceFileName : null,
      step: value.step === 2 || value.step === 3 || value.step === 4 ? value.step : 1,
      duration: typeof value.duration === "number" ? value.duration : null,
      clipCount: typeof value.clipCount === "number" ? value.clipCount : 0,
      updatedAt: value.updatedAt,
      lastActivityAt: typeof value.lastActivityAt === "number" ? value.lastActivityAt : value.updatedAt,
      fileMtime: typeof value.fileMtime === "number" ? value.fileMtime : null,
    };
  }
  return { version: INDEX_VERSION, entries };
}

export interface ScannedSession {
  id: string;
  /** Gate mtime observed by the scan, or `null` when the gate was unreadable. */
  fileMtime: number | null;
  /** The parsed gate; `null` when the scan skipped it because nothing changed. */
  project: ProjectData | null;
}

/**
 * Rebuild the index from a complete folder scan. Folders that vanished drop out;
 * unchanged folders keep their cached entry; an unreadable gate keeps its old
 * entry (the session still exists) but is re-read on the next scan.
 */
export function reconcileIndex(previous: SessionIndex, scanned: ScannedSession[]): SessionIndex {
  const entries: Record<string, SessionIndexEntry> = {};
  for (const item of scanned) {
    if (item.project) {
      entries[item.id] = entryFromProject(item.project, item.fileMtime);
      continue;
    }
    const known = previous.entries[item.id];
    if (known) entries[item.id] = { ...known, fileMtime: item.fileMtime };
  }
  return { version: INDEX_VERSION, entries };
}

export interface TrashEntry {
  id: string;
  /** Deletion time from the trash marker, or `null` when the marker is missing. */
  deletedAt: number | null;
}

export interface TrashPlan {
  /** Older than the retention window: remove the folder. */
  purge: string[];
  /** No usable marker: stamp it with `now`, so retention starts from now. */
  stamp: string[];
  keep: string[];
}

export function planTrashPurge(
  entries: TrashEntry[],
  now: number,
  retentionMs: number = TRASH_RETENTION_MS,
): TrashPlan {
  const plan: TrashPlan = { purge: [], stamp: [], keep: [] };
  for (const entry of entries) {
    if (entry.deletedAt === null) {
      plan.stamp.push(entry.id);
    } else if (now - entry.deletedAt >= retentionMs) {
      plan.purge.push(entry.id);
    } else {
      plan.keep.push(entry.id);
    }
  }
  return plan;
}

export function serializeTrashMarker(id: string, name: string, deletedAt: number): string {
  return JSON.stringify({ id, name, deletedAt });
}

export function parseTrashMarker(text: string | null): number | null {
  if (text === null) return null;
  try {
    const payload: unknown = JSON.parse(text);
    if (isRecord(payload) && typeof payload.deletedAt === "number" && Number.isFinite(payload.deletedAt)) {
      return payload.deletedAt;
    }
  } catch {
    /* A corrupt marker is treated like a missing one. */
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
