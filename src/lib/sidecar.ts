/**
 * Desktop-shell sidecar lifecycle bridge.
 *
 * The Tauri shell starts `backend.exe` asynchronously on an ephemeral port and
 * publishes `sidecar://status` events as it transitions from `starting` to
 * `ready` (or a diagnostic failure phase). Browser builds and mocked tests with
 * no shell handler return `null`, falling back transparently to normal `/health`
 * polling.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";

import { setSidecarBootPending, setSidecarToken, setSidecarUrl } from "@/lib/api";
import { isTauriRuntime } from "@/lib/media";

export const SIDECAR_STATUS_EVENT = "sidecar://status";

export type SidecarShellPhase =
  | "starting"
  | "ready"
  | "missing"
  | "spawn_error"
  | "exited"
  | "timeout";

export interface SidecarShellStatus {
  phase: SidecarShellPhase;
  url: string | null;
  port: number | null;
  generation: number;
  executable: string | null;
  executableExists: boolean;
  startupMs: number | null;
  exitCode: number | null;
  error: string | null;
  recentOutput: string[];
  logPath: string;
  shellLogPath: string;
}

const VALID_PHASES: ReadonlySet<string> = new Set([
  "starting",
  "ready",
  "missing",
  "spawn_error",
  "exited",
  "timeout",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Validate and normalize a shell snapshot, stripping any secret `token` so it
 * never lands on `SidecarShellStatus` or exported diagnostics bundles.
 */
function extractShellStatus(raw: unknown): {
  status: SidecarShellStatus;
  token: string | null;
} | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.phase !== "string" || !VALID_PHASES.has(raw.phase)) return null;

  const recentOutput = Array.isArray(raw.recentOutput)
    ? raw.recentOutput.filter((item): item is string => typeof item === "string")
    : [];

  return {
    status: {
      phase: raw.phase as SidecarShellPhase,
      url: asNullableString(raw.url),
      port: asNullableNumber(raw.port),
      generation:
        typeof raw.generation === "number" && Number.isFinite(raw.generation) ? raw.generation : 0,
      executable: asNullableString(raw.executable),
      executableExists: raw.executableExists === true,
      startupMs: asNullableNumber(raw.startupMs),
      exitCode: asNullableNumber(raw.exitCode),
      error: asNullableString(raw.error),
      recentOutput,
      logPath: typeof raw.logPath === "string" ? raw.logPath : "",
      shellLogPath: typeof raw.shellLogPath === "string" ? raw.shellLogPath : "",
    },
    token: asNullableString(raw.token),
  };
}

export function normalizeSidecarShellStatus(raw: unknown): SidecarShellStatus | null {
  return extractShellStatus(raw)?.status ?? null;
}

let currentStatus: SidecarShellStatus | null = null;
const listeners = new Set<() => void>();

function publishStatus(next: SidecarShellStatus | null): void {
  currentStatus = next;
  for (const listener of listeners) listener();
}

export function getSidecarShellStatus(): SidecarShellStatus | null {
  return currentStatus;
}

export function subscribeSidecarShellStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSidecarShellStatus(): SidecarShellStatus | null {
  return useSyncExternalStore(
    subscribeSidecarShellStatus,
    getSidecarShellStatus,
    getSidecarShellStatus,
  );
}

export function resetSidecarShellStatusForTests(): void {
  setSidecarToken(null);
  publishStatus(null);
}

function isFailurePhase(phase: SidecarShellPhase): boolean {
  return (
    phase === "missing" ||
    phase === "spawn_error" ||
    phase === "exited" ||
    phase === "timeout"
  );
}

/**
 * Apply a normalized shell snapshot to both the subscriber cache and `api.ts`'s
 * runtime URL / token / boot-pending flags. Rejects stale generations and
 * same-generation regressions back to `"starting"`.
 */
export function applySidecarShellStatus(
  next: SidecarShellStatus,
  token?: string | null,
): SidecarShellStatus {
  if (currentStatus) {
    if (next.generation < currentStatus.generation) {
      return currentStatus;
    }
    if (
      next.generation === currentStatus.generation &&
      currentStatus.phase !== "starting" &&
      next.phase === "starting"
    ) {
      return currentStatus;
    }
  }
  if (isFailurePhase(next.phase)) {
    setSidecarToken(null);
  } else if (token !== undefined) {
    setSidecarToken(token);
  }
  if (next.phase === "starting") {
    setSidecarUrl(null);
    setSidecarBootPending(true);
  } else if (next.url) {
    setSidecarUrl(next.url);
  } else {
    setSidecarUrl(null);
    setSidecarBootPending(false);
  }
  publishStatus(next);
  return next;
}

export async function fetchSidecarShellStatus(): Promise<SidecarShellStatus | null> {
  if (!isTauriRuntime()) return null;
  try {
    const raw = await invoke<unknown>("sidecar_status");
    const extracted = extractShellStatus(raw);
    if (!extracted) {
      setSidecarBootPending(false);
      return null;
    }
    return applySidecarShellStatus(extracted.status, extracted.token);
  } catch {
    setSidecarBootPending(false);
    return null;
  }
}

export async function restartDesktopSidecar(): Promise<SidecarShellStatus | null> {
  if (!isTauriRuntime()) return null;
  try {
    const raw = await invoke<unknown>("restart_sidecar");
    const extracted = extractShellStatus(raw);
    if (!extracted) return null;
    return applySidecarShellStatus(extracted.status, extracted.token);
  } catch {
    return null;
  }
}

/**
 * Subscribe to `sidecar://status` and fetch the initial shell snapshot once.
 * Safe in browser builds (no-op) and handles cleanup before `listen()` resolves.
 */
export function startDesktopSidecarSync(
  onStatus: (status: SidecarShellStatus | null) => void,
): () => void {
  if (!isTauriRuntime()) return () => {};

  let disposed = false;
  let receivedEvent = false;
  let unlisten: (() => void) | null = null;

  void listen<unknown>(SIDECAR_STATUS_EVENT, (event) => {
    if (disposed) return;
    const extracted = extractShellStatus(event.payload);
    if (!extracted) return;
    receivedEvent = true;
    const applied = applySidecarShellStatus(extracted.status, extracted.token);
    onStatus(applied);
  })
    .then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    })
    .catch(() => {});

  void fetchSidecarShellStatus().then((status) => {
    if (disposed) return;
    if (status === null && receivedEvent) return;
    onStatus(status);
  });

  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}
