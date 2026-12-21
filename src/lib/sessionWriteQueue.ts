/**
 * Serialized session writer. Pure scheduling logic with an injected `write`, so
 * the ordering rules are unit-testable without a filesystem.
 *
 * Rules:
 * - At most one write runs at a time, so an older snapshot can never land after
 *   a newer one.
 * - Per session only the latest snapshot is kept (latest wins); snapshots that
 *   were superseded while queued are never written.
 * - A **merge** (a background result for a session that is not open) is not a
 *   snapshot: it is applied to whatever state the session has when it is
 *   written, so it can never be lost to a concurrent save. Merges are applied
 *   in the order they were queued, and each one is applied exactly once.
 * - A failed write is retried with a delay; a newer snapshot supersedes it.
 * - `flush` waits until everything queued so far is durable (or times out), which
 *   is what the quit path needs.
 */

import type { ProjectData } from "./projectTypes";

export type SessionWriteOutcome = "written" | "unchanged";

/** A pure change applied to a session's state at write time. */
export type SessionMerge = (project: ProjectData) => ProjectData;

export interface SessionWriteQueueOptions {
  /** Write one session. Returns `"unchanged"` when the content did not change. */
  write: (project: ProjectData) => Promise<SessionWriteOutcome>;
  /**
   * Read a session's current state, used as the base for a merge. Returns
   * `null` when the session does not exist on disk.
   */
  load?: (projectId: string) => Promise<ProjectData | null>;
  onSaved?: (projectId: string, savedAt: number, project: ProjectData) => void;
  onFailed?: (projectId: string, error: unknown) => void;
  /**
   * A merge was dropped because the session does not exist. The caller can keep
   * the result somewhere else instead of losing it.
   */
  onDropped?: (projectId: string) => void;
  onPendingChange?: (pending: number) => void;
  retryDelayMs?: number;
  maxRetries?: number;
  now?: () => number;
}

export interface SessionWriteQueue {
  enqueue(project: ProjectData): void;
  /** Queue a change applied to the session's state when it is written. */
  enqueueMerge(projectId: string, merge: SessionMerge, onDropped?: () => void): void;
  /** Forget a session's queued work and wait for any write already running. */
  drop(projectId: string): Promise<void>;
  /** Resolves `true` once every queued snapshot and merge is durable, `false` on timeout. */
  flush(timeoutMs: number): Promise<boolean>;
  pending(): number;
}

interface QueuedMerge {
  apply: SessionMerge;
  onDropped?: () => void;
}

/** The queued work for one session. */
interface SessionWork {
  /** The newest snapshot; an older queued snapshot is dropped. */
  snapshot: ProjectData | null;
  /** Merges to apply, in the order they were queued, paired with their fallback callbacks. */
  merges: QueuedMerge[];
}

export function createSessionWriteQueue(options: SessionWriteQueueOptions): SessionWriteQueue {
  const latest = new Map<string, SessionWork>();
  /** Sessions whose last write failed; retried after exponential cooldown. */
  const retryAt = new Map<string, number>();
  const retryAttempts = new Map<string, number>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const idleWaiters: Array<() => void> = [];
  const stoppedWaiters: Array<() => void> = [];
  const retryDelayMs = options.retryDelayMs ?? 3000;
  const maxRetries = options.maxRetries ?? 5;
  const now = options.now ?? Date.now;
  let inFlight: string | null = null;
  let running = false;

  function workFor(projectId: string): SessionWork {
    let work = latest.get(projectId);
    if (!work) {
      work = { snapshot: null, merges: [] };
      latest.set(projectId, work);
    }
    return work;
  }

  function pending(): number {
    return latest.size + (inFlight && !latest.has(inFlight) ? 1 : 0);
  }

  function notify(): void {
    options.onPendingChange?.(pending());
  }

  function isIdle(): boolean {
    return !running && latest.size === 0;
  }

  function resolveWaiters(list: Array<() => void>): void {
    for (const resolve of list.splice(0)) resolve();
  }

  function clearRetry(projectId: string): void {
    const timer = retryTimers.get(projectId);
    if (timer !== undefined) clearTimeout(timer);
    retryTimers.delete(projectId);
    retryAt.delete(projectId);
    retryAttempts.delete(projectId);
  }

  function scheduleRetry(projectId: string): boolean {
    const attempt = (retryAttempts.get(projectId) ?? 0) + 1;
    if (attempt > maxRetries) {
      clearRetry(projectId);
      return false;
    }
    retryAttempts.set(projectId, attempt);
    const delay = retryDelayMs * 2 ** (attempt - 1);
    const timer = retryTimers.get(projectId);
    if (timer !== undefined) clearTimeout(timer);
    retryAt.set(projectId, now() + delay);
    const handle = setTimeout(() => {
      retryTimers.delete(projectId);
      retryAt.delete(projectId);
      kick();
    }, delay);
    retryTimers.set(projectId, handle);
    return true;
  }

  async function drain(): Promise<void> {
    if (running) return;
    running = true;
    try {
      for (;;) {
        // Pick the next session that is not cooling down after a failed write.
        let projectId: string | null = null;
        for (const [id] of latest) {
          const until = retryAt.get(id);
          if (until === undefined || until <= now()) {
            projectId = id;
            break;
          }
        }
        if (projectId === null) break;

        const work = latest.get(projectId);
        if (!work) break;
        const snapshot = work.snapshot;
        const mergeCount = work.merges.length;
        inFlight = projectId;
        notify();
        let saved = false;
        let savedProject: ProjectData | null = null;
        try {
          // A queued snapshot is the base without touching the disk, so a plain
          // save starts immediately. A merge reads the session from disk.
          const fromDisk = snapshot === null && mergeCount > 0;
          const base =
            snapshot ??
            (mergeCount > 0 && options.load ? await options.load(projectId) : null);
          if (!base) {
            // Nothing to merge into: the session does not exist. Drop only the
            // attempted merges and invoke each merge's paired fallback callback.
            const dropped = work.merges.splice(0, mergeCount);
            if (!work.snapshot && work.merges.length === 0) {
              latest.delete(projectId);
            }
            if (dropped.length > 0) {
              options.onDropped?.(projectId);
              for (const entry of dropped) entry.onDropped?.();
            }
          } else {
            const batch = work.merges.slice(0, mergeCount);
            const merged = batch.reduce((current, entry) => entry.apply(current), base);
            // New work may have arrived while the base was being read. Recompute
            // instead of writing a state that would drop it.
            const changed =
              fromDisk && (work.snapshot !== snapshot || work.merges.length !== mergeCount);
            if (!changed) {
              savedProject = merged;
              // "unchanged" is durable but not a new save: it must not refresh the
              // session's "saved at" stamp.
              saved = (await options.write(merged)) === "written";
              // Only the work that was actually written is retired.
              work.merges.splice(0, mergeCount);
              if (work.snapshot === snapshot) work.snapshot = null;
              if (!work.snapshot && work.merges.length === 0) latest.delete(projectId);
              clearRetry(projectId);
            }
          }
        } catch (error) {
          options.onFailed?.(projectId, error);
          if (latest.has(projectId)) {
            const retrying = scheduleRetry(projectId);
            if (!retrying) {
              // Give up after maxRetries so a permanently broken path cannot loop forever.
              const abandoned = latest.get(projectId);
              latest.delete(projectId);
              if (abandoned) {
                for (const entry of abandoned.merges) entry.onDropped?.();
              }
            }
          }
        } finally {
          inFlight = null;
        }
        if (saved && savedProject) options.onSaved?.(projectId, now(), savedProject);
        notify();
      }
    } finally {
      running = false;
      resolveWaiters(stoppedWaiters);
      if (isIdle()) resolveWaiters(idleWaiters);
    }
  }

  function kick(): void {
    void drain();
  }

  function waitUntilStopped(): Promise<void> {
    if (!running) return Promise.resolve();
    return new Promise((resolve) => stoppedWaiters.push(resolve));
  }

  return {
    enqueue(project) {
      clearRetry(project.id);
      const work = workFor(project.id);
      work.snapshot = project;
      notify();
      kick();
    },

    enqueueMerge(projectId, merge, onDropped) {
      clearRetry(projectId);
      const work = workFor(projectId);
      work.merges.push({ apply: merge, onDropped });
      notify();
      kick();
    },

    async drop(projectId) {
      latest.delete(projectId);
      clearRetry(projectId);
      notify();
      await waitUntilStopped();
    },

    flush(timeoutMs) {
      // A flush must not wait out a retry cooldown: it forces the retry.
      for (const [id, until] of [...retryAt]) {
        if (until > now()) retryAt.delete(id);
      }
      for (const [id, timer] of [...retryTimers]) {
        clearTimeout(timer);
        retryTimers.delete(id);
      }
      kick();
      if (isIdle()) return Promise.resolve(true);
      return new Promise((resolve) => {
        const finish = (durable: boolean) => {
          clearTimeout(timer);
          const index = idleWaiters.indexOf(onIdle);
          if (index >= 0) idleWaiters.splice(index, 1);
          resolve(durable);
        };
        const onIdle = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        idleWaiters.push(onIdle);
      });
    },

    pending,
  };
}
