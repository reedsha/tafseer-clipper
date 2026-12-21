/**
 * Desktop session storage service: the serialized writer, the session index
 * cache, the one-time migration from legacy autosave files, and the trash purge.
 *
 * Session folders on disk are the truth. The index only makes startup instant
 * and is rebuilt from the folders whenever it is missing or stale.
 */

import { AUTOSAVE_PREFIX, isDesktopRuntime } from "./projectFile";
import type { ProjectData, RecentProject } from "./projectTypes";
import {
  emptyIndex,
  entryFromProject,
  recentsFromIndex,
  reconcileIndex,
  type SessionIndex,
} from "./sessionIndex";
import {
  planLegacyMigration,
  runLegacyMigration,
  type LegacyCandidate,
  type MigrationReport,
  type StorageMarker,
} from "./sessionMigration";
import { SessionDisk, migrationPortFor, type SessionFs, type TranscriptStatus } from "./sessionDisk";
import {
  LAYOUT_VERSION,
  PROJECTS_DIR_NAME,
  isSafeSessionId,
  joinPath,
} from "./sessionLayout";
import {
  createSessionWriteQueue,
  type SessionWriteOutcome,
  type SessionWriteQueue,
} from "./sessionWriteQueue";

export type ProjectStorageEvent =
  | { type: "saved"; projectId: string; savedAt: number; project: ProjectData }
  | { type: "failed"; projectId: string; message: string }
  | { type: "pending"; count: number };

type ProjectStorageListener = (event: ProjectStorageEvent) => void;

const LOAD_FLUSH_TIMEOUT_MS = 10_000;

class ProjectStorage {
  private readonly listeners = new Set<ProjectStorageListener>();
  private readonly queue: SessionWriteQueue;
  private diskPromise: Promise<SessionDisk> | null = null;
  private bootPromise: Promise<RecentProject[]> | null = null;
  private index: SessionIndex = emptyIndex();
  private indexReady = false;
  /** Sessions written while boot was still reading the folders. */
  private readonly bootTouched = new Map<string, ProjectData>();
  /** Sessions trashed while boot was still reading the folders. */
  private readonly bootDeleted = new Set<string>();
  private lastMigration: MigrationReport | null = null;
  /**
   * The open session has edits that have not been handed to the writer yet.
   * Counted as pending work so a close request waits for the debounce instead
   * of dropping the edits.
   */
  private unsaved = false;

  constructor() {
    this.queue = createSessionWriteQueue({
      write: (project) => this.persist(project),
      // A merge for a session that is not open reads that session's gate from
      // disk first, avoiding reloading large transcript/peaks payloads.
      load: (projectId) => this.readForMerge(projectId),
      onSaved: (projectId, savedAt, project) => {
        this.emit({ type: "saved", projectId, savedAt, project });
      },
      onFailed: (projectId, error) =>
        this.emit({ type: "failed", projectId, message: describeError(error) }),
      onPendingChange: () => this.notifyPending(),
    });
  }

  /** Track whether the open session has edits not yet queued for writing. */
  setUnsaved(unsaved: boolean): void {
    if (this.unsaved === unsaved) return;
    this.unsaved = unsaved;
    this.notifyPending();
  }

  subscribe(listener: ProjectStorageListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Hand a snapshot to the serialized writer. Returns immediately. */
  enqueue(project: ProjectData): void {
    this.queue.enqueue(project);
  }

  /**
   * Apply a change to a session that is not open. The change runs against the
   * session's on-disk state at write time, so a background result lands in the
   * session that started it and is durable even if the app is closed right
   * after.
   *
   * `onMissing` runs when the session has no folder on disk (it was never
   * saved, or it was deleted while the job ran). The caller keeps the result
   * in the browser journal so it is not lost.
   */
  mergeInto(
    projectId: string,
    merge: (project: ProjectData) => ProjectData,
    onMissing?: () => void,
  ): void {
    this.queue.enqueueMerge(
      projectId,
      (project) => {
        const next = merge(project);
        if (next === project) return project;
        // The session changed, so its activity clock moves: the sidebar groups
        // work by when the editor last touched the session.
        const now = Date.now();
        return { ...next, updatedAt: now, lastActivityAt: now };
      },
      onMissing,
    );
  }

  /** Read a session's gate for a background merge without reloading the transcript. */
  private async readForMerge(projectId: string): Promise<ProjectData | null> {
    const disk = await this.disk();
    return disk.readGateProject(projectId);
  }

  pending(): number {
    return this.queue.pending() + (this.unsaved ? 1 : 0);
  }

  private notifyPending(): void {
    const count = this.pending();
    this.emit({ type: "pending", count });
    void reportPendingToShell(count);
  }

  /** Resolves `true` once every queued snapshot is on disk, `false` on timeout. */
  flush(timeoutMs: number): Promise<boolean> {
    return this.queue.flush(timeoutMs);
  }

  /** Read a session from disk, after any queued snapshot of it has landed. */
  async load(projectId: string): Promise<ProjectData | null> {
    return (await this.loadWithStatus(projectId))?.project ?? null;
  }

  /**
   * Read a session and report what was found beside it. A session whose
   * transcript or waveform is gone still opens: the editor sees the session
   * without that part and can put it back.
   */
  async loadWithStatus(
    projectId: string,
  ): Promise<{ project: ProjectData; transcriptStatus: TranscriptStatus } | null> {
    await this.queue.flush(LOAD_FLUSH_TIMEOUT_MS);
    const loaded = await (await this.disk()).readSession(projectId);
    if (!loaded) return null;
    return { project: loaded.project, transcriptStatus: loaded.transcriptStatus };
  }

  /** Move a session folder to trash. The queued snapshot is dropped first. */
  async trash(projectId: string, name: string): Promise<boolean> {
    await this.queue.drop(projectId);
    this.bootTouched.delete(projectId);
    if (!this.indexReady) this.bootDeleted.add(projectId);
    const disk = await this.disk();
    const removed = await disk.trashSession(projectId, name, Date.now());
    if (this.indexReady && this.index.entries[projectId]) {
      delete this.index.entries[projectId];
      await this.writeIndexSafely(disk);
    }
    return removed;
  }

  /**
   * Run the startup work once: migrate legacy files when needed, rebuild the
   * index from the folders, and purge expired trash. Resolves the session list.
   */
  boot(customFolder: string): Promise<RecentProject[]> {
    if (!this.bootPromise) this.bootPromise = this.runBoot(customFolder);
    return this.bootPromise;
  }

  /** Migration report from this launch, for diagnostics. */
  migrationReport(): MigrationReport | null {
    return this.lastMigration;
  }

  private disk(): Promise<SessionDisk> {
    if (!this.diskPromise) this.diskPromise = createTauriSessionDisk();
    return this.diskPromise;
  }

  /** Record an imported session in the startup index immediately. */
  async registerImported(project: ProjectData): Promise<void> {
    const disk = await this.disk();
    const fileMtime = await disk.gateMtime(project.id);
    if (this.indexReady) {
      this.index.entries[project.id] = entryFromProject(project, fileMtime);
      await this.writeIndexSafely(disk);
    } else {
      this.bootTouched.set(project.id, project);
    }
  }

  private async persist(project: ProjectData): Promise<SessionWriteOutcome> {
    const disk = await this.disk();
    const outcome = await disk.writeSession(project);
    if (outcome === "written") {
      const fileMtime = await disk.gateMtime(project.id);
      if (this.indexReady) {
        this.index.entries[project.id] = entryFromProject(project, fileMtime);
        await this.writeIndexSafely(disk);
      } else {
        this.bootTouched.set(project.id, project);
      }
    }
    return outcome;
  }

  /** The index is a cache: a failed write is repaired by the next folder scan. */
  private async writeIndexSafely(disk: SessionDisk): Promise<void> {
    try {
      await disk.writeIndex(this.index);
    } catch {
      /* Rebuilt from the session folders on the next launch. */
    }
  }

  private async runBoot(customFolder: string): Promise<RecentProject[]> {
    const disk = await this.disk();
    try {
      const marker = await disk.readMarker();
      if ((marker.layoutVersion ?? 0) < LAYOUT_VERSION) {
        this.lastMigration = await this.migrate(disk, marker, customFolder);
      }
      if ((marker.layoutVersion ?? 0) >= LAYOUT_VERSION) {
        // Migration is done: after the grace window the originals inside the
        // managed projects root move aside and are eventually purged. External
        // user folders are left untouched (we no longer expand fs scope to them).
        await disk.retireLegacyFiles(
          [disk.root],
          Date.now(),
          undefined,
          new Set(Object.keys(marker.migrated)),
        );
      }
    } catch {
      /* Migration is retried on the next launch; the legacy files are untouched. */
    }

    let index = (await disk.readIndex()) ?? emptyIndex();
    try {
      index = reconcileIndex(index, await disk.scanSessions(index));
    } catch {
      /* The scan failed: keep the cached index rather than dropping entries. */
    }
    for (const [projectId, project] of this.bootTouched) {
      if (this.bootDeleted.has(projectId)) continue;
      index.entries[projectId] = entryFromProject(project, await disk.gateMtime(projectId));
    }
    for (const deletedId of this.bootDeleted) {
      delete index.entries[deletedId];
    }
    this.bootTouched.clear();
    this.bootDeleted.clear();
    this.index = index;
    this.indexReady = true;
    await this.writeIndexSafely(disk);

    try {
      await disk.purgeTrash(Date.now());
    } catch {
      /* Retried on the next launch. */
    }
    return recentsFromIndex(index);
  }

  private async migrate(
    disk: SessionDisk,
    marker: StorageMarker,
    customFolder: string,
  ): Promise<MigrationReport> {
    const candidates = await collectLegacyCandidates(disk, customFolder);
    const plan = planLegacyMigration(candidates);
    return runLegacyMigration(plan, marker, migrationPortFor(disk), new Date().toISOString());
  }

  private emit(event: ProjectStorageEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/** Singleton used by the project store and the close dialog. */
export const projectStorage = new ProjectStorage();

/** Absolute session store root, or `null` outside the desktop shell. */
export async function sessionStoreRoot(): Promise<string | null> {
  if (!isDesktopRuntime()) return null;
  try {
    const { appLocalDataDir } = await import("@tauri-apps/api/path");
    return joinPath(await appLocalDataDir(), PROJECTS_DIR_NAME);
  } catch {
    return null;
  }
}

/**
 * The absolute path of a session's folder, or `null` outside the desktop shell.
 * A relative asset path (`assets/<name>`) is resolved against it.
 */
export async function sessionFolderPath(sessionId: string): Promise<string | null> {
  const root = await sessionStoreRoot();
  if (!root || !isSafeSessionId(sessionId)) return null;
  return joinPath(root, sessionId);
}

async function createTauriSessionDisk(): Promise<SessionDisk> {
  const { appLocalDataDir } = await import("@tauri-apps/api/path");
  const root = joinPath(await appLocalDataDir(), PROJECTS_DIR_NAME);
  return new SessionDisk(createTauriSessionFs(), root);
}

function createTauriSessionFs(): SessionFs {
  const fsModule = import("@tauri-apps/plugin-fs");
  const coreModule = import("@tauri-apps/api/core");
  return {
    async exists(path) {
      return (await fsModule).exists(path);
    },
    async readText(path) {
      const fs = await fsModule;
      if (!(await fs.exists(path))) return null;
      return fs.readTextFile(path);
    },
    async readBytes(path) {
      const fs = await fsModule;
      if (!(await fs.exists(path))) return null;
      return fs.readFile(path);
    },
    async mkdir(path) {
      await (await fsModule).mkdir(path, { recursive: true });
    },
    async listDir(path) {
      const entries = await (await fsModule).readDir(path);
      return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory }));
    },
    async mtime(path) {
      try {
        const info = await (await fsModule).stat(path);
        return info.mtime ? info.mtime.getTime() : null;
      } catch {
        return null;
      }
    },
    async rename(from, to) {
      await (await fsModule).rename(from, to);
    },
    async remove(path) {
      await (await fsModule).remove(path, { recursive: true });
    },
    async writeText(path, contents, keepBackup) {
      await (await coreModule).invoke("write_session_text_atomic", { path, contents, keepBackup });
    },
    async writeBytes(path, bytes) {
      await (await coreModule).invoke("write_session_bytes_atomic", {
        path,
        bytes: Array.from(bytes),
      });
    },
  };
}

async function collectLegacyCandidates(
  disk: SessionDisk,
  customFolder: string,
): Promise<LegacyCandidate[]> {
  const candidates: LegacyCandidate[] = [];
  candidates.push(...(await disk.readLegacyFolder(disk.root)));

  const folder = customFolder.trim();
  if (folder && !samePath(folder, disk.root)) {
    try {
      const entries = await readLegacyTafseerFolder(folder);
      for (const entry of entries) {
        candidates.push({
          source: `disk:${entry.path}`,
          kind: "disk",
          text: entry.text,
        });
      }
    } catch (error) {
      candidates.push({
        source: `disk:${folder}`,
        kind: "disk",
        text: null,
        readError: describeError(error),
      });
    }
  }

  candidates.push(...journalCandidates());
  return candidates;
}

function journalCandidates(): LegacyCandidate[] {
  const candidates: LegacyCandidate[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(AUTOSAVE_PREFIX)) continue;
      candidates.push({ source: `journal:${key}`, kind: "journal", text: localStorage.getItem(key) });
    }
  } catch {
    /* Storage unavailable: there is nothing to migrate from it. */
  }
  return candidates;
}

interface LegacyFolderEntry {
  name: string;
  path: string;
  text: string;
}

/** Read top-level `.tafseer` files from a user-chosen legacy folder without expanding FS scope. */
async function readLegacyTafseerFolder(folder: string): Promise<LegacyFolderEntry[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<LegacyFolderEntry[]>("read_legacy_tafseer_folder", { folderPath: folder });
}

function samePath(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
  return normalize(a) === normalize(b);
}

let pendingReportChain: Promise<void> = Promise.resolve();
let lastReportedPending: number | null = null;

async function reportPendingToShell(count: number): Promise<void> {
  if (!isDesktopRuntime() || lastReportedPending === count) return;
  lastReportedPending = count;
  pendingReportChain = pendingReportChain.then(async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("set_pending_saves", { count });
    } catch {
      /* Older shells lack the command; the window then closes as it always did. */
    }
  });
  await pendingReportChain;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
