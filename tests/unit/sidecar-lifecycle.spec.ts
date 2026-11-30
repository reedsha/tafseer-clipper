import { expect, test } from "@playwright/test";

import {
  getSidecarUrl,
  isSidecarBootPending,
  setSidecarBootPending,
  setSidecarUrl,
} from "../../src/lib/api";
import { buildDiagnostics } from "../../src/lib/diagnostics";
import {
  applySidecarShellStatus,
  getSidecarShellStatus,
  normalizeSidecarShellStatus,
  resetSidecarShellStatusForTests,
  type SidecarShellStatus,
} from "../../src/lib/sidecar";

function withMockWindow<T>(
  mockWindow: Record<string, unknown>,
  run: () => Promise<T> | T,
): Promise<T> | T {
  const host = globalThis as { window?: unknown };
  const hadWindow = "window" in host;
  const previousWindow = host.window;
  host.window = mockWindow;
  try {
    const result = run();
    if (result && typeof (result as Promise<T>).finally === "function") {
      return (result as Promise<T>).finally(() => {
        if (hadWindow) host.window = previousWindow;
        else delete host.window;
      });
    }
    if (hadWindow) host.window = previousWindow;
    else delete host.window;
    return result;
  } catch (error) {
    if (hadWindow) host.window = previousWindow;
    else delete host.window;
    throw error;
  }
}

function makeShellSnapshot(
  patch: Partial<SidecarShellStatus> = {},
): SidecarShellStatus {
  return {
    phase: "starting",
    url: null,
    port: null,
    generation: 1,
    executable: "C:\\Program Files\\Tafseer Clipper\\backend\\backend.exe",
    executableExists: true,
    startupMs: null,
    exitCode: null,
    error: null,
    recentOutput: [],
    logPath: "C:\\Users\\test\\AppData\\Local\\Tafseer Clipper\\logs\\sidecar.log",
    shellLogPath: "C:\\Users\\test\\AppData\\Local\\Tafseer Clipper\\logs\\shell.log",
    ...patch,
  };
}

test.describe("sidecar runtime URL & boot-pending state", () => {
  test.beforeEach(() => {
    setSidecarUrl(null);
    setSidecarBootPending(false);
    resetSidecarShellStatusForTests();
  });

  test("resolves runtime URL, falls back to 8008 when cleared, and tracks boot pending", async () => {
    await withMockWindow({}, () => {
      expect(getSidecarUrl()).toBe("http://127.0.0.1:8008");
      expect(isSidecarBootPending()).toBe(false);

      setSidecarBootPending(true);
      expect(isSidecarBootPending()).toBe(true);
      expect(getSidecarUrl()).toBe("http://127.0.0.1:8008");

      setSidecarUrl("http://127.0.0.1:52378/");
      expect(getSidecarUrl()).toBe("http://127.0.0.1:52378");
      expect(isSidecarBootPending()).toBe(false);

      setSidecarUrl(null);
      expect(getSidecarUrl()).toBe("http://127.0.0.1:8008");
    });
  });

  test("normalizes valid Rust snapshots and returns null for null or unknown inputs", () => {
    expect(normalizeSidecarShellStatus(null)).toBeNull();
    expect(normalizeSidecarShellStatus(undefined)).toBeNull();
    expect(normalizeSidecarShellStatus("starting")).toBeNull();
    expect(normalizeSidecarShellStatus({ phase: "unknown_phase" })).toBeNull();

    const parsed = normalizeSidecarShellStatus({
      phase: "timeout",
      url: null,
      port: null,
      generation: 2,
      executable: "C:\\App\\backend\\backend.exe",
      executableExists: true,
      startupMs: 120000,
      exitCode: null,
      error: "The processing engine did not finish starting within 120s.",
      recentOutput: ["line 1", 42, "line 2"],
      logPath: "C:\\Logs\\sidecar.log",
      shellLogPath: "C:\\Logs\\shell.log",
    });

    expect(parsed).toEqual({
      phase: "timeout",
      url: null,
      port: null,
      generation: 2,
      executable: "C:\\App\\backend\\backend.exe",
      executableExists: true,
      startupMs: 120000,
      exitCode: null,
      error: "The processing engine did not finish starting within 120s.",
      recentOutput: ["line 1", "line 2"],
      logPath: "C:\\Logs\\sidecar.log",
      shellLogPath: "C:\\Logs\\shell.log",
    });
  });

  test("applySidecarShellStatus drives URL and boot-pending across transitions", async () => {
    await withMockWindow({}, () => {
      const starting = makeShellSnapshot({ phase: "starting", url: null });
      applySidecarShellStatus(starting);
      expect(getSidecarShellStatus()).toEqual(starting);
      expect(isSidecarBootPending()).toBe(true);

      const ready = makeShellSnapshot({
        phase: "ready",
        url: "http://127.0.0.1:53345",
        port: 53345,
        startupMs: 1840,
      });
      applySidecarShellStatus(ready);
      expect(getSidecarUrl()).toBe("http://127.0.0.1:53345");
      expect(isSidecarBootPending()).toBe(false);

      const exited = makeShellSnapshot({
        phase: "exited",
        url: null,
        port: null,
        exitCode: 1,
        error: "Exited early",
      });
      applySidecarShellStatus(exited);
      expect(getSidecarUrl()).toBe("http://127.0.0.1:8008");
      expect(isSidecarBootPending()).toBe(false);

      const missing = makeShellSnapshot({
        phase: "missing",
        url: "http://127.0.0.1:8008",
        port: 8008,
        executableExists: false,
      });
      applySidecarShellStatus(missing);
      expect(getSidecarUrl()).toBe("http://127.0.0.1:8008");
      expect(isSidecarBootPending()).toBe(false);
    });
  });

  test("buildDiagnostics includes shell snapshot & logs and never probes :8008 on shell failure", async () => {
    const failedShell = makeShellSnapshot({
      phase: "timeout",
      url: null,
      port: null,
      startupMs: 120000,
      error: "The processing engine did not finish starting within 120s.",
      recentOutput: ["Initializing CUDA runtime"],
    });

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("fetch should not be called when shell sidecar timed out");
    }) as typeof fetch;

    try {
      const rawJson = await withMockWindow(
        {
          __TAURI_INTERNALS__: {
            invoke: async (cmd: string) => {
              if (cmd === "sidecar_status") return failedShell;
              return null;
            },
          },
        },
        () =>
          buildDiagnostics({
            health: null,
            sidecarStatus: "offline",
            sidecarError: null,
            lastAutosaveError: null,
          }),
      );

      expect(fetchCalls).toBe(0);
      const parsed = JSON.parse(rawJson) as {
        sidecar: { url: string | null; error: string | null; shell: SidecarShellStatus | null };
        paths: { sidecar_log: string | null; shell_log: string | null };
      };
      expect(parsed.sidecar.url).toBeNull();
      expect(parsed.sidecar.error).toBe(failedShell.error);
      expect(parsed.sidecar.shell).toEqual(failedShell);
      expect(parsed.paths.sidecar_log).toBe(failedShell.logPath);
      expect(parsed.paths.shell_log).toBe(failedShell.shellLogPath);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
