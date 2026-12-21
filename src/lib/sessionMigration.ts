/**
 * One-time migration from the legacy autosave files into session folders.
 *
 * Copy, never move: the legacy files stay where they are. The migration is
 * resumable: each session is marked in `storage.json` only after its copy has
 * been written and read back, and the layout version is set only when nothing
 * is left to retry. Planning is pure; the executor talks to storage through a
 * port so tests can inject failures.
 */

import { parseProjectPayload } from "./projectFile";
import type { ProjectData } from "./projectTypes";
import { LAYOUT_VERSION } from "./sessionLayout";

export interface LegacyCandidate {
  /** Where the copy came from, for the report, e.g. `disk:<path>` or `journal:<key>`. */
  source: string;
  kind: "disk" | "journal";
  /** `null` when the source could not be read at all. */
  text: string | null;
  readError?: string;
}

export interface MigrationMarkerEntry {
  source: string;
  updatedAt: number;
  migratedAt: string;
}

export interface StorageMarker {
  /** `null` until a migration has completed. */
  layoutVersion: number | null;
  migrated: Record<string, MigrationMarkerEntry>;
}

export function emptyMarker(): StorageMarker {
  return { layoutVersion: null, migrated: {} };
}

export function parseMarker(text: string | null): StorageMarker {
  if (text === null) return emptyMarker();
  try {
    const payload: unknown = JSON.parse(text);
    if (!isRecord(payload)) return emptyMarker();
    const migrated: Record<string, MigrationMarkerEntry> = {};
    if (isRecord(payload.migrated)) {
      for (const [id, value] of Object.entries(payload.migrated)) {
        if (!isRecord(value) || typeof value.updatedAt !== "number") continue;
        migrated[id] = {
          source: typeof value.source === "string" ? value.source : "",
          updatedAt: value.updatedAt,
          migratedAt: typeof value.migratedAt === "string" ? value.migratedAt : "",
        };
      }
    }
    return {
      layoutVersion: typeof payload.layoutVersion === "number" ? payload.layoutVersion : null,
      migrated,
    };
  } catch {
    return emptyMarker();
  }
}

export function serializeMarker(marker: StorageMarker): string {
  return JSON.stringify(marker, null, 2);
}

export interface MigrationPlan {
  chosen: Array<{ candidate: LegacyCandidate; project: ProjectData }>;
  /** Sources that hold an older copy of a session already chosen from a newer one. */
  superseded: string[];
  unreadable: Array<{ source: string; reason: string }>;
  /** Transient folder/file read failures that should keep migration retryable. */
  readErrors: Array<{ source: string; reason: string }>;
}

/**
 * Pick one copy per session id. The newest `updatedAt` wins; on a tie a disk
 * copy beats a browser-journal copy. Files already in session format (gates)
 * are not legacy copies and are skipped.
 */
export function planLegacyMigration(candidates: LegacyCandidate[]): MigrationPlan {
  const best = new Map<string, { candidate: LegacyCandidate; project: ProjectData }>();
  const superseded: string[] = [];
  const unreadable: MigrationPlan["unreadable"] = [];
  const readErrors: MigrationPlan["readErrors"] = [];

  for (const candidate of candidates) {
    if (candidate.text === null) {
      const reason = candidate.readError ?? "could not be read";
      if (candidate.readError) {
        readErrors.push({ source: candidate.source, reason });
      }
      unreadable.push({ source: candidate.source, reason });
      continue;
    }
    let project: ProjectData;
    try {
      const payload: unknown = JSON.parse(candidate.text);
      if (isRecord(payload) && payload.companions !== undefined) {
        unreadable.push({ source: candidate.source, reason: "already in session format" });
        continue;
      }
      project = parseProjectPayload(payload);
    } catch (error) {
      unreadable.push({
        source: candidate.source,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const current = best.get(project.id);
    if (!current) {
      best.set(project.id, { candidate, project });
    } else if (isNewerCopy(candidate, project, current.candidate, current.project)) {
      superseded.push(current.candidate.source);
      best.set(project.id, { candidate, project });
    } else {
      superseded.push(candidate.source);
    }
  }

  return { chosen: [...best.values()], superseded, unreadable, readErrors };
}

function isNewerCopy(
  candidate: LegacyCandidate,
  project: ProjectData,
  rival: LegacyCandidate,
  rivalProject: ProjectData,
): boolean {
  if (project.updatedAt !== rivalProject.updatedAt) return project.updatedAt > rivalProject.updatedAt;
  return candidate.kind === "disk" && rival.kind === "journal";
}

export interface MigrationPort {
  /** `updatedAt` of the copy already in the session folder, or `null` when absent. */
  existingUpdatedAt(projectId: string): Promise<number | null>;
  write(project: ProjectData): Promise<void>;
  /** Read the written copy back and confirm it matches what was migrated. */
  verify(project: ProjectData): Promise<boolean>;
  saveMarker(marker: StorageMarker): Promise<void>;
}

export interface MigrationReport {
  migrated: string[];
  /** Already migrated earlier, or a newer copy already exists in the session folder. */
  kept: string[];
  superseded: string[];
  unreadable: Array<{ source: string; reason: string }>;
  failed: Array<{ projectId: string; source: string; reason: string }>;
  layoutComplete: boolean;
}

export async function runLegacyMigration(
  plan: MigrationPlan,
  marker: StorageMarker,
  port: MigrationPort,
  migratedAt: string,
): Promise<MigrationReport> {
  const report: MigrationReport = {
    migrated: [],
    kept: [],
    superseded: [...plan.superseded],
    unreadable: [...plan.unreadable],
    failed: plan.readErrors.map((item) => ({
      projectId: item.source,
      source: item.source,
      reason: item.reason,
    })),
    layoutComplete: false,
  };

  for (const { candidate, project } of plan.chosen) {
    const id = project.id;
    if (marker.migrated[id]) {
      report.kept.push(id);
      continue;
    }
    try {
      const existing = await port.existingUpdatedAt(id);
      if (existing !== null && existing > project.updatedAt) {
        // A newer copy already lives in the session folder. Never regress it.
        marker.migrated[id] = { source: candidate.source, updatedAt: existing, migratedAt };
        await port.saveMarker(marker);
        report.kept.push(id);
        continue;
      }
      await port.write(project);
      if (!(await port.verify(project))) {
        throw new Error("The copy did not read back the same way it was written.");
      }
      marker.migrated[id] = { source: candidate.source, updatedAt: project.updatedAt, migratedAt };
      await port.saveMarker(marker);
      report.migrated.push(id);
    } catch (error) {
      report.failed.push({
        projectId: id,
        source: candidate.source,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (report.failed.length === 0) {
    marker.layoutVersion = LAYOUT_VERSION;
    await port.saveMarker(marker);
    report.layoutComplete = true;
  }
  return report;
}

/**
 * Comparison key for verification. Waveform peaks are stored as Float32, so both
 * sides are rounded the same way before comparing, and scratch `audioPath` is
 * cleared to match the serialized gate.
 */
export function canonicalMigrationKey(project: ProjectData): string {
  const transcript = project.transcript
    ? {
        ...project.transcript,
        peaks: project.transcript.peaks?.map((value) => Math.fround(value)),
      }
    : project.transcript;
  return JSON.stringify({ ...project, transcript, audioPath: null });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
