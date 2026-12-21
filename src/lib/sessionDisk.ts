/**
 * Session folders on disk. All storage rules live here and talk to the
 * filesystem only through the `SessionFs` port, so tests can run them against an
 * in-memory filesystem.
 */

import { parseProjectPayload } from "./projectFile";
import type { ProjectData } from "./projectTypes";
import {
  GATE_BACKUP_FILE_NAME,
  GATE_FILE_NAME,
  INDEX_FILE_NAME,
  LEGACY_BACKUP_DIR_NAME,
  PEAKS_FILE_NAME,
  STORAGE_FILE_NAME,
  TRANSCRIPT_FILE_NAME,
  TRASH_DIR_NAME,
  TRASH_MARKER_FILE_NAME,
  TRASH_RETENTION_MS,
  isSafeSessionId,
  joinPath,
  parseGate,
  parseTranscript,
  serializeGate,
  serializeTranscript,
  type ParsedGate,
  type SessionCompanions,
} from "./sessionLayout";
import {
  parseIndex,
  parseTrashMarker,
  planTrashPurge,
  serializeTrashMarker,
  type ScannedSession,
  type SessionIndex,
  type TrashEntry,
} from "./sessionIndex";
import {
  canonicalMigrationKey,
  parseMarker,
  serializeMarker,
  emptyMarker,
  type LegacyCandidate,
  type MigrationPort,
  type StorageMarker,
} from "./sessionMigration";

/** The filesystem operations storage needs. Writes are atomic in the shell. */
export interface SessionFs {
  exists(path: string): Promise<boolean>;
  /** `null` when the file does not exist; throws on other read errors. */
  readText(path: string): Promise<string | null>;
  readBytes(path: string): Promise<Uint8Array | null>;
  mkdir(path: string): Promise<void>;
  listDir(path: string): Promise<Array<{ name: string; isDirectory: boolean }>>;
  /** Modification time in ms, or `null` when the path is missing. */
  mtime(path: string): Promise<number | null>;
  rename(from: string, to: string): Promise<void>;
  /** Recursive removal of a file or folder. */
  remove(path: string): Promise<void>;
  writeText(path: string, contents: string, keepBackup: boolean): Promise<void>;
  writeBytes(path: string, bytes: Uint8Array): Promise<void>;
}

export type TranscriptStatus = "none" | "attached" | "missing" | "mismatch";

export interface LoadedSession {
  project: ProjectData;
  transcriptStatus: TranscriptStatus;
  /** `backup` when the gate was unreadable and the previous generation was used. */
  source: "gate" | "backup";
}

export class SessionDisk {
  readonly root: string;
  private readonly fs: SessionFs;
  /** Companion pointers currently on disk, per session. */
  private readonly companions = new Map<string, SessionCompanions | null>();
  /** Content key of the last transcript written or read by this process, per session. */
  private readonly transcriptKeys = new Map<string, string>();
  /** Content key of the last gate written or read by this process, per session. */
  private readonly gateKeys = new Map<string, string>();
  /** Sessions loaded from `.bak` so the next write does not clobber the good backup. */
  private readonly recoveredFromBackup = new Set<string>();
  /** Reference-keyed memo so unchanged transcripts skip re-serialization on every save. */
  private readonly transcriptRefKeys = new WeakMap<
    NonNullable<ProjectData["transcript"]>,
    { transcriptId: string | null; key: string }
  >();
  /** Bounded LRU cache (max 32) of serialized transcript content keys by session id. */
  private readonly maxCachedKeys = 32;

  constructor(fs: SessionFs, root: string) {
    this.fs = fs;
    this.root = root;
  }

  sessionDir(id: string): string {
    return joinPath(this.root, id);
  }

  gatePath(id: string): string {
    return joinPath(this.root, id, GATE_FILE_NAME);
  }

  backupPath(id: string): string {
    return joinPath(this.root, id, GATE_BACKUP_FILE_NAME);
  }

  transcriptPath(id: string): string {
    return joinPath(this.root, id, TRANSCRIPT_FILE_NAME);
  }

  peaksPath(id: string): string {
    return joinPath(this.root, id, PEAKS_FILE_NAME);
  }

  trashRoot(): string {
    return joinPath(this.root, TRASH_DIR_NAME);
  }

  legacyBackupRoot(): string {
    return joinPath(this.root, LEGACY_BACKUP_DIR_NAME);
  }

  indexPath(): string {
    return joinPath(this.root, INDEX_FILE_NAME);
  }

  storagePath(): string {
    return joinPath(this.root, STORAGE_FILE_NAME);
  }

  /** Observed gate mtime on disk, or `null` when missing. */
  async gateMtime(id: string): Promise<number | null> {
    return this.fs.mtime(this.gatePath(id));
  }

  /**
   * Write one session. Companions (transcript + peaks) are written only when the
   * transcript content or identity changes; the gate is skipped when its content
   * is unchanged. Order matters: companions first, gate last, so the gate never
   * points at a transcript that is not on disk yet.
   */
  async writeSession(project: ProjectData): Promise<"written" | "unchanged"> {
    const id = project.id;
    if (!isSafeSessionId(id)) {
      throw new Error(`Session id "${id}" cannot be used as a folder name.`);
    }
    await this.fs.mkdir(this.sessionDir(id));

    let companions = this.companions.get(id) ?? null;
    if (project.transcript) {
      const refMemo = this.transcriptRefKeys.get(project.transcript);
      const cachedKey = this.transcriptKeys.get(id);
      if (
        refMemo &&
        refMemo.transcriptId === project.transcriptId &&
        cachedKey === refMemo.key &&
        companions?.transcriptId === project.transcriptId
      ) {
        // Fast path: same TranscriptData reference already written to disk.
        this.transcriptKeys.delete(id);
        this.transcriptKeys.set(id, cachedKey);
      } else {
        const serialized = serializeTranscript(project.transcript, project.transcriptId);
        const transcriptKey = `${serialized.peakCount}\n${serialized.text}`;
        const desired: SessionCompanions = {
          transcriptId: project.transcriptId,
          peakCount: serialized.peakCount,
        };
        if (cachedKey !== transcriptKey || !sameCompanions(companions, desired)) {
          await this.fs.writeBytes(this.peaksPath(id), serialized.peaks);
          await this.fs.writeText(this.transcriptPath(id), serialized.text, false);
          this.setTranscriptKey(id, transcriptKey);
          companions = desired;
        }
        this.transcriptRefKeys.set(project.transcript, {
          transcriptId: project.transcriptId,
          key: transcriptKey,
        });
      }
    } else if (project.transcriptId === null) {
      companions = null;
      this.transcriptKeys.delete(id);
    } else if (companions?.transcriptId !== project.transcriptId) {
      // Preserve companion pointers when saving a gate whose transcript file is
      // missing on disk, so reopening still surfaces the missing-transcript notice.
      const onDisk =
        (await this.tryParseGate(this.gatePath(id)))?.companions ??
        (await this.tryParseGate(this.backupPath(id)))?.companions ??
        null;
      companions =
        onDisk?.transcriptId === project.transcriptId
          ? onDisk
          : { transcriptId: project.transcriptId, peakCount: 0 };
    }

    const { text, key } = serializeGate(project, companions, new Date().toISOString());
    if (this.gateKeys.get(id) === key) return "unchanged";
    const keepBackup = !this.recoveredFromBackup.has(id);
    await this.fs.writeText(this.gatePath(id), text, keepBackup);
    this.recoveredFromBackup.delete(id);
    this.gateKeys.set(id, key);
    this.companions.set(id, companions);
    return "written";
  }

  private setTranscriptKey(id: string, key: string): void {
    this.transcriptKeys.delete(id);
    this.transcriptKeys.set(id, key);
    while (this.transcriptKeys.size > this.maxCachedKeys) {
      const oldest = this.transcriptKeys.keys().next().value;
      if (oldest === undefined) break;
      this.transcriptKeys.delete(oldest);
    }
  }

  /**
   * Load one session with its transcript. Falls back to the previous gate
   * generation when the current one is unreadable. Returns `null` when neither
   * generation can be read.
   */
  async readSession(id: string): Promise<LoadedSession | null> {
    const attempts: Array<{ path: string; source: "gate" | "backup" }> = [
      { path: this.gatePath(id), source: "gate" },
      { path: this.backupPath(id), source: "backup" },
    ];
    for (const { path, source } of attempts) {
      const parsed = await this.tryParseGate(path);
      if (!parsed) continue;
      const attached = await this.attachTranscript(id, parsed);
      // The backup may describe companion files written after it, so the
      // pairing is re-checked on the next write instead of trusted.
      this.companions.set(id, source === "gate" ? parsed.companions : null);
      if (source === "gate") {
        this.recoveredFromBackup.delete(id);
        const { key: gateKey } = serializeGate(attached.project, parsed.companions, "");
        this.gateKeys.set(id, gateKey);
      } else {
        this.recoveredFromBackup.add(id);
        this.gateKeys.delete(id);
      }
      if (source === "gate" && attached.status === "attached" && attached.project.transcript) {
        const serialized = serializeTranscript(
          attached.project.transcript,
          attached.project.transcriptId,
        );
        const transcriptKey = `${serialized.peakCount}\n${serialized.text}`;
        this.setTranscriptKey(id, transcriptKey);
        this.transcriptRefKeys.set(attached.project.transcript, {
          transcriptId: attached.project.transcriptId,
          key: transcriptKey,
        });
      } else {
        this.transcriptKeys.delete(id);
      }
      return { project: attached.project, transcriptStatus: attached.status, source };
    }
    return null;
  }

  /** Gate only, without the transcript. Used by scans, merges and migration checks. */
  async readGateProject(id: string): Promise<ProjectData | null> {
    const primary = await this.tryParseGate(this.gatePath(id));
    if (primary) {
      this.recoveredFromBackup.delete(id);
      return primary.project;
    }
    const backup = await this.tryParseGate(this.backupPath(id));
    if (backup) {
      this.recoveredFromBackup.add(id);
      return backup.project;
    }
    return null;
  }

  /** Move a session folder into trash and stamp its deletion time. */
  async trashSession(id: string, name: string, now: number): Promise<boolean> {
    const from = this.sessionDir(id);
    if (!(await this.fs.exists(from))) return false;
    await this.fs.mkdir(this.trashRoot());
    let to = joinPath(this.trashRoot(), id);
    if (await this.fs.exists(to)) to = joinPath(this.trashRoot(), `${id}-${now}`);
    await this.fs.rename(from, to);
    this.companions.delete(id);
    this.transcriptKeys.delete(id);
    this.gateKeys.delete(id);
    this.recoveredFromBackup.delete(id);
    try {
      const marker = serializeTrashMarker(id, name, now);
      await this.fs.writeText(joinPath(to, TRASH_MARKER_FILE_NAME), marker, false);
    } catch {
      /* An unmarked folder is stamped by the next purge, so retention still applies. */
    }
    return true;
  }

  /**
   * Remove trash folders older than the retention window. Folders without a
   * usable marker are stamped with `now` instead of being removed.
   */
  async purgeTrash(now: number): Promise<{ purged: string[]; stamped: string[] }> {
    const trash = this.trashRoot();
    if (!(await this.fs.exists(trash))) return { purged: [], stamped: [] };
    const folders = (await this.fs.listDir(trash)).filter(
      (entry) => entry.isDirectory && isSafeSessionId(entry.name),
    );
    const entries: TrashEntry[] = [];
    for (const folder of folders) {
      const markerPath = joinPath(trash, folder.name, TRASH_MARKER_FILE_NAME);
      const text = await this.fs.readText(markerPath).catch(() => null);
      entries.push({ id: folder.name, deletedAt: parseTrashMarker(text) });
    }
    const plan = planTrashPurge(entries, now);
    const purged: string[] = [];
    const stamped: string[] = [];
    for (const name of plan.purge) {
      try {
        await this.fs.remove(joinPath(trash, name));
        purged.push(name);
      } catch {
        /* Locked by another process; retried on the next launch. */
      }
    }
    for (const name of plan.stamp) {
      try {
        const marker = serializeTrashMarker(name, name, now);
        await this.fs.writeText(joinPath(trash, name, TRASH_MARKER_FILE_NAME), marker, false);
        stamped.push(name);
      } catch {
        /* Stamped on a later purge. */
      }
    }
    return { purged, stamped };
  }

  /**
   * Downgrade grace ends after the retention window: legacy `.tafseer` files are
   * moved out of the folders they were auto-saved into and into `legacy-backup/`
   * (still readable), then backups older than the window are purged. Only call
   * this once migration has completed; it never touches session folders.
   */
  async retireLegacyFiles(
    folders: string[],
    now: number,
    retentionMs: number = TRASH_RETENTION_MS,
    migratedIds?: ReadonlySet<string>,
  ): Promise<{ retired: string[]; purged: string[] }> {
    const retired: string[] = [];
    const purged: string[] = [];
    const backupRoot = this.legacyBackupRoot();
    for (const folder of folders) {
      let entries: Array<{ name: string; isDirectory: boolean }>;
      try {
        if (!(await this.fs.exists(folder))) continue;
        entries = await this.fs.listDir(folder);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory || !entry.name.toLowerCase().endsWith(".tafseer")) continue;
        const source = joinPath(folder, entry.name);
        const mtime = await this.fs.mtime(source);
        if (mtime === null || now - mtime < retentionMs) continue;
        try {
          // Copy rather than rename: the fresh copy restarts the retention clock,
          // so a file that was already old when it moved is still recoverable for
          // another full window.
          const text = await this.fs.readText(source);
          if (text === null) continue;
          if (migratedIds) {
            const payload = JSON.parse(text) as unknown;
            const parsed = parseProjectPayload(payload);
            if (!migratedIds.has(parsed.id)) continue;
          }
          await this.fs.mkdir(backupRoot);
          const destination = await this.uniqueBackupPath(backupRoot, entry.name, now);
          await this.fs.writeText(destination, text, false);
          await this.fs.remove(source);
          retired.push(destination);
        } catch {
          /* Unparseable or locked files are never deleted here; retried on the next launch. */
        }
      }
    }
    try {
      if (await this.fs.exists(backupRoot)) {
        for (const entry of await this.fs.listDir(backupRoot)) {
          const path = joinPath(backupRoot, entry.name);
          const mtime = await this.fs.mtime(path);
          if (mtime === null || now - mtime < retentionMs) continue;
          try {
            await this.fs.remove(path);
            purged.push(path);
          } catch {
            /* Retried on the next launch. */
          }
        }
      }
    } catch {
      /* Retried on the next launch. */
    }
    return { retired, purged };
  }

  private async uniqueBackupPath(backupRoot: string, name: string, now: number): Promise<string> {
    const base = joinPath(backupRoot, name);
    if (!(await this.fs.exists(base))) return base;
    if (name.toLowerCase().endsWith(".tafseer")) {
      const stem = name.slice(0, -".tafseer".length);
      return joinPath(backupRoot, `${stem}.${now}.tafseer`);
    }
    return joinPath(backupRoot, `${name}.${now}.tafseer`);
  }

  /**
   * Walk the session folders. Gates are parsed only when the folder is new or its
   * gate mtime changed since the index recorded it. Falls back to the `.bak`
   * generation when the primary gate is missing or unreadable.
   */
  async scanSessions(previous: SessionIndex): Promise<ScannedSession[]> {
    if (!(await this.fs.exists(this.root))) return [];
    const scanned: ScannedSession[] = [];
    for (const entry of await this.fs.listDir(this.root)) {
      if (!entry.isDirectory || !isSafeSessionId(entry.name)) continue;
      if (entry.name === TRASH_DIR_NAME || entry.name === LEGACY_BACKUP_DIR_NAME) continue;
      const id = entry.name;
      const fileMtime = await this.fs.mtime(this.gatePath(id));
      const hasBackup = fileMtime === null && (await this.fs.mtime(this.backupPath(id))) !== null;
      if (fileMtime === null && !hasBackup) continue;
      const known = previous.entries[id];
      if (fileMtime !== null && known && known.fileMtime === fileMtime) {
        scanned.push({ id, fileMtime, project: null });
        continue;
      }
      const gate = await this.tryParseGate(this.gatePath(id));
      if (gate) {
        scanned.push({ id, fileMtime, project: gate.project });
        continue;
      }
      const backup = await this.tryParseGate(this.backupPath(id));
      scanned.push({ id, fileMtime: null, project: backup?.project ?? null });
    }
    return scanned;
  }

  async readIndex(): Promise<SessionIndex | null> {
    const text = await this.fs.readText(this.indexPath()).catch(() => null);
    return text === null ? null : parseIndex(text);
  }

  async writeIndex(index: SessionIndex): Promise<void> {
    await this.fs.mkdir(this.root);
    await this.fs.writeText(this.indexPath(), JSON.stringify(index), false);
  }

  async readMarker(): Promise<StorageMarker> {
    // Read errors propagate on purpose: an unreadable marker must not be treated
    // as "never migrated", which would re-run the migration.
    if (!(await this.fs.exists(this.storagePath()))) return emptyMarker();
    return parseMarker(await this.fs.readText(this.storagePath()));
  }

  async writeMarker(marker: StorageMarker): Promise<void> {
    await this.fs.mkdir(this.root);
    await this.fs.writeText(this.storagePath(), serializeMarker(marker), false);
  }

  /** Top-level `.tafseer` files in a folder, as migration candidates. */
  async readLegacyFolder(folder: string): Promise<LegacyCandidate[]> {
    if (!(await this.fs.exists(folder))) return [];
    const candidates: LegacyCandidate[] = [];
    for (const entry of await this.fs.listDir(folder)) {
      if (entry.isDirectory || !entry.name.toLowerCase().endsWith(".tafseer")) continue;
      const path = joinPath(folder, entry.name);
      try {
        candidates.push({ source: `disk:${path}`, kind: "disk", text: await this.fs.readText(path) });
      } catch (error) {
        candidates.push({
          source: `disk:${path}`,
          kind: "disk",
          text: null,
          readError: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return candidates;
  }

  private async tryParseGate(path: string): Promise<ParsedGate | null> {
    try {
      const text = await this.fs.readText(path);
      return text === null ? null : parseGate(text);
    } catch {
      return null;
    }
  }

  private async attachTranscript(
    id: string,
    parsed: ParsedGate,
  ): Promise<{ project: ProjectData; status: TranscriptStatus }> {
    const { project, companions } = parsed;
    if (!companions) return { project, status: "none" };
    const text = await this.fs.readText(this.transcriptPath(id)).catch(() => null);
    if (text === null) return { project, status: "missing" };
    const peakBytes = await this.fs.readBytes(this.peaksPath(id)).catch(() => null);
    let loaded: ReturnType<typeof parseTranscript>;
    try {
      loaded = parseTranscript(text, peakBytes);
    } catch {
      return { project, status: "missing" };
    }
    if (loaded.transcriptId !== companions.transcriptId || loaded.transcriptId !== project.transcriptId) {
      return { project, status: "mismatch" };
    }
    return { project: { ...project, transcript: loaded.transcript }, status: "attached" };
  }
}

/** The migration's storage port, backed by the same session folders the app uses. */
export function migrationPortFor(disk: SessionDisk): MigrationPort {
  return {
    existingUpdatedAt: async (projectId) =>
      (await disk.readGateProject(projectId))?.updatedAt ?? null,
    write: async (project) => {
      await disk.writeSession(project);
    },
    verify: async (project) => {
      const loaded = await disk.readSession(project.id);
      if (!loaded || loaded.source !== "gate") return false;
      const expectedTranscript = project.transcript ? "attached" : "none";
      if (loaded.transcriptStatus !== expectedTranscript) return false;
      return canonicalMigrationKey(loaded.project) === canonicalMigrationKey(project);
    },
    saveMarker: (next) => disk.writeMarker(next),
  };
}

function sameCompanions(current: SessionCompanions | null, desired: SessionCompanions): boolean {
  return (
    current !== null &&
    current.transcriptId === desired.transcriptId &&
    current.peakCount === desired.peakCount
  );
}
