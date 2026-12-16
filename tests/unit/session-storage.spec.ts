import { expect, test } from "@playwright/test";

import { MIN_RENDERABLE_CLIP_SECONDS, applyCutBuffer } from "../../src/lib/clipMath";

import { serializeProject } from "../../src/lib/projectFile";
import {
  emptyIndex,
  entryFromProject,
  parseIndex,
  parseTrashMarker,
  planTrashPurge,
  reconcileIndex,
  recentsFromIndex,
  serializeTrashMarker,
  type SessionIndex,
} from "../../src/lib/sessionIndex";
import {
  decodePeaks,
  encodePeaks,
  isSafeSessionId,
  joinPath,
  parseGate,
  parseTranscript,
  serializeGate,
  serializeTranscript,
} from "../../src/lib/sessionLayout";
import { SessionDisk, migrationPortFor, type SessionFs } from "../../src/lib/sessionDisk";
import {
  emptyMarker,
  parseMarker,
  planLegacyMigration,
  runLegacyMigration,
  type LegacyCandidate,
} from "../../src/lib/sessionMigration";
import { createSessionWriteQueue } from "../../src/lib/sessionWriteQueue";
import type { ProjectClip, ProjectData, TranscriptData } from "../../src/lib/projectTypes";

const ROOT = "/mem/projects";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 30);
const MIGRATED_AT = "2026-11-30T00:00:00.000Z";

function makeProject(id: string, patch: Partial<ProjectData> = {}): ProjectData {
  return {
    schemaVersion: 1,
    id,
    name: `Lecture ${id}`,
    mode: "lecture",
    sourcePath: "/videos/lecture.mp4",
    sourceFileName: "lecture.mp4",
    duration: 3600,
    step: 2,
    transcriptId: null,
    transcript: null,
    audioPath: null,
    basePrompt: "prompt",
    promptPresetId: null,
    sessionGuide: "",
    clips: [],
    selectedClipId: null,
    subtitles: {},
    export: {
      resolution: "1080x1920",
      framing: "blur-fill",
      useNvenc: true,
      exportSrt: true,
      filenameTemplate: "{LectureName}_Clip{01}.mp4",
      outputDir: null,
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    lastActivityAt: 1_000,
    ...patch,
  };
}

function makeClip(id: string): ProjectClip {
  return {
    id,
    title: `Clip ${id}`,
    rationale: "",
    start: 10,
    end: 40,
    speechStart: 12,
    speechEnd: 38,
    approved: true,
    createdAt: 1,
  };
}

function makeTranscript(text: string): TranscriptData {
  return {
    language: "th",
    languageProbability: 0.98,
    segments: [{ id: 0, start: 0, end: 2, text, words: [{ text, start: 0, end: 2 }] }],
    peaks: [0.1, 0.5, 0.25, 1],
  };
}

function parentOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

/** In-memory filesystem with the same semantics as the Tauri adapter. */
class MemoryFs implements SessionFs {
  readonly files = new Map<string, string | Uint8Array>();
  readonly dirs = new Set<string>();
  readonly writes: string[] = [];
  private readonly mtimes = new Map<string, number>();
  private clock = NOW;
  failWrite: ((path: string) => boolean) | null = null;

  seed(path: string, text: string): void {
    this.ensureDir(parentOf(path));
    this.store(path, text);
  }

  setMtime(path: string, value: number): void {
    this.mtimes.set(path, value);
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dirs.has(path);
  }

  async readText(path: string): Promise<string | null> {
    const value = this.files.get(path);
    if (value === undefined) return null;
    if (typeof value !== "string") throw new Error(`not text: ${path}`);
    return value;
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    const value = this.files.get(path);
    if (value === undefined) return null;
    return typeof value === "string" ? new TextEncoder().encode(value) : value;
  }

  async mkdir(path: string): Promise<void> {
    this.ensureDir(path);
  }

  async listDir(path: string): Promise<Array<{ name: string; isDirectory: boolean }>> {
    if (!this.dirs.has(path)) throw new Error(`no such directory: ${path}`);
    const prefix = `${path}/`;
    const found = new Map<string, boolean>();
    for (const file of this.files.keys()) {
      if (!file.startsWith(prefix)) continue;
      const [head, ...rest] = file.slice(prefix.length).split("/");
      found.set(head, rest.length > 0 || found.get(head) === true);
    }
    for (const dir of this.dirs) {
      if (!dir.startsWith(prefix)) continue;
      const head = dir.slice(prefix.length).split("/")[0];
      if (head) found.set(head, true);
    }
    return [...found].map(([name, isDirectory]) => ({ name, isDirectory }));
  }

  async mtime(path: string): Promise<number | null> {
    return this.mtimes.get(path) ?? null;
  }

  async rename(from: string, to: string): Promise<void> {
    if (!(await this.exists(from))) throw new Error(`missing: ${from}`);
    this.ensureDir(parentOf(to));
    for (const file of [...this.files.keys()]) {
      if (file !== from && !file.startsWith(`${from}/`)) continue;
      const target = to + file.slice(from.length);
      this.files.set(target, this.files.get(file) ?? "");
      this.mtimes.set(target, this.mtimes.get(file) ?? 0);
      this.files.delete(file);
      this.mtimes.delete(file);
    }
    for (const dir of [...this.dirs]) {
      if (dir !== from && !dir.startsWith(`${from}/`)) continue;
      this.dirs.delete(dir);
      this.dirs.add(to + dir.slice(from.length));
    }
  }

  async remove(path: string): Promise<void> {
    for (const file of [...this.files.keys()]) {
      if (file === path || file.startsWith(`${path}/`)) {
        this.files.delete(file);
        this.mtimes.delete(file);
      }
    }
    for (const dir of [...this.dirs]) {
      if (dir === path || dir.startsWith(`${path}/`)) this.dirs.delete(dir);
    }
  }

  async writeText(path: string, contents: string, keepBackup: boolean): Promise<void> {
    this.guard(path);
    this.ensureDir(parentOf(path));
    if (keepBackup) {
      const previous = this.files.get(path);
      if (previous !== undefined) this.store(`${path}.bak`, previous);
    }
    this.store(path, contents);
  }

  async writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    this.guard(path);
    this.ensureDir(parentOf(path));
    this.store(path, new Uint8Array(bytes));
  }

  text(path: string): string {
    const value = this.files.get(path);
    if (typeof value !== "string") throw new Error(`no text at ${path}`);
    return value;
  }

  private guard(path: string): void {
    if (this.failWrite?.(path)) throw new Error(`injected write failure: ${path}`);
  }

  private store(path: string, value: string | Uint8Array): void {
    this.files.set(path, value);
    this.mtimes.set(path, ++this.clock);
    this.writes.push(path);
  }

  private ensureDir(path: string): void {
    let current = path;
    while (current && current !== "/" && !this.dirs.has(current)) {
      this.dirs.add(current);
      current = parentOf(current);
    }
  }
}

function legacy(source: string, project: ProjectData, kind: "disk" | "journal" = "disk"): LegacyCandidate {
  return { source, kind, text: serializeProject(project) };
}

test.describe("clip trim floor", () => {
  test("a cut shorter than the renderer floor grows around its midpoint", () => {
    const cut = applyCutBuffer(10, 10.1, { duration: 600, buffer: 0, autoPad: false });
    expect(cut.end - cut.start).toBeCloseTo(MIN_RENDERABLE_CLIP_SECONDS, 5);
    expect(cut.start).toBeLessThanOrEqual(10);
    expect(cut.end).toBeGreaterThanOrEqual(10.1);
  });

  test("the floor is pushed inward at the start and the end of the lecture", () => {
    const atStart = applyCutBuffer(0, 0.05, { duration: 600, buffer: 0, autoPad: false });
    expect(atStart.start).toBe(0);
    expect(atStart.end).toBeCloseTo(MIN_RENDERABLE_CLIP_SECONDS, 5);

    const atEnd = applyCutBuffer(599.95, 600, { duration: 600, buffer: 0, autoPad: false });
    expect(atEnd.end).toBe(600);
    expect(atEnd.start).toBeCloseTo(600 - MIN_RENDERABLE_CLIP_SECONDS, 5);
  });

  test("a normal buffered cut is unchanged", () => {
    const cut = applyCutBuffer(10, 20, { duration: 600, buffer: 2, autoPad: true });
    expect(cut).toEqual({ start: 8, end: 22 });
  });

  test("a lecture shorter than the floor is not stretched past its duration", () => {
    const cut = applyCutBuffer(0, 0.2, { duration: 0.3, buffer: 0, autoPad: false });
    expect(cut.start).toBe(0);
    expect(cut.end).toBeCloseTo(0.3, 5);
  });
});

test.describe("session layout codec", () => {
  test("gate round-trips without an inline transcript", () => {
    const project = makeProject("s1", {
      transcriptId: "t1",
      transcript: makeTranscript("สวัสดี"),
      clips: [makeClip("c1")],
      selectedClipId: "c1",
    });
    const { text } = serializeGate(project, { transcriptId: "t1", peakCount: 4 }, MIGRATED_AT);
    const payload = JSON.parse(text);
    expect(payload.schemaVersion).toBe(2);
    expect(payload.project.transcript).toBeNull();
    expect(payload.companions).toEqual({ transcriptId: "t1", peakCount: 4 });

    const parsed = parseGate(text);
    expect(parsed.project.name).toBe("Lecture s1");
    expect(parsed.project.transcript).toBeNull();
    expect(parsed.project.clips.map((clip) => clip.id)).toEqual(["c1"]);
    expect(parsed.companions).toEqual({ transcriptId: "t1", peakCount: 4 });
  });

  test("the content key ignores the save timestamp but follows content", () => {
    const project = makeProject("s1");
    const first = serializeGate(project, null, "2026-11-30T00:00:00.000Z");
    const second = serializeGate(project, null, "2026-11-30T01:00:00.000Z");
    expect(first.text).not.toBe(second.text);
    expect(first.key).toBe(second.key);
    const renamed = serializeGate({ ...project, name: "Renamed" }, null, MIGRATED_AT);
    expect(renamed.key).not.toBe(first.key);
  });

  test("waveform peaks round-trip as Float32 and ignore a torn trailing byte", () => {
    const peaks = [0.1, 0.5, 1];
    expect(decodePeaks(encodePeaks(peaks))).toEqual(peaks.map((value) => Math.fround(value)));
    expect(decodePeaks(new Uint8Array(10))).toHaveLength(2);
  });

  test("transcript companion round-trips and degrades when the waveform does not match", () => {
    const serialized = serializeTranscript(makeTranscript("ทดสอบ"), "t1");
    const parsed = parseTranscript(serialized.text, serialized.peaks);
    expect(parsed.transcriptId).toBe("t1");
    expect(parsed.transcript.segments[0].text).toBe("ทดสอบ");
    expect(parsed.transcript.peaks).toEqual([0.1, 0.5, 0.25, 1].map((value) => Math.fround(value)));

    const degraded = parseTranscript(serialized.text, new Uint8Array(3));
    expect(degraded.transcript.segments).toHaveLength(1);
    expect(degraded.transcript.peaks).toBeUndefined();
  });

  test("the gate parser refuses a newer schema and accepts legacy full files", () => {
    const newer = JSON.stringify({ format: "tafseer-project", schemaVersion: 3, project: makeProject("x") });
    expect(() => parseGate(newer)).toThrow(/newer app version/);

    const legacyFull = serializeProject(makeProject("old", { name: "From v1" }));
    const parsed = parseGate(legacyFull);
    expect(parsed.project.name).toBe("From v1");
    expect(parsed.companions).toBeNull();
  });

  test("path joining keeps the base separator and session ids stay folder-safe", () => {
    expect(joinPath("C:\\data\\projects\\", "a", "b.json")).toBe("C:\\data\\projects\\a\\b.json");
    expect(joinPath("/mem/projects", "a", "b")).toBe("/mem/projects/a/b");
    expect(isSafeSessionId("3f2a9c1e-7b4d-4a8e-9f10-2c3d4e5f6a7b")).toBe(true);
    expect(isSafeSessionId("../escape")).toBe(false);
    expect(isSafeSessionId("a/b")).toBe(false);
    expect(isSafeSessionId("")).toBe(false);
  });
});

test.describe("session index and trash policy", () => {
  test("reconcile adds new sessions, keeps unchanged ones and drops vanished folders", () => {
    const previous: SessionIndex = {
      version: 1,
      entries: {
        aaa: entryFromProject(makeProject("aaa"), 100),
        gone: entryFromProject(makeProject("gone"), 50),
      },
    };
    const next = reconcileIndex(previous, [
      { id: "aaa", fileMtime: 100, project: null },
      { id: "bbb", fileMtime: 200, project: makeProject("bbb") },
    ]);
    expect(Object.keys(next.entries).sort()).toEqual(["aaa", "bbb"]);
    expect(next.entries.aaa.fileMtime).toBe(100);
    expect(next.entries.bbb.name).toBe("Lecture bbb");
  });

  test("an unreadable gate keeps its cached entry but forgets the observed mtime", () => {
    const previous: SessionIndex = {
      version: 1,
      entries: { aaa: entryFromProject(makeProject("aaa", { name: "Known" }), 100) },
    };
    const next = reconcileIndex(previous, [{ id: "aaa", fileMtime: null, project: null }]);
    expect(next.entries.aaa.name).toBe("Known");
    expect(next.entries.aaa.fileMtime).toBeNull();
  });

  test("the index lists newest sessions first and rejects malformed files", () => {
    const index = reconcileIndex(emptyIndex(), [
      { id: "old", fileMtime: 1, project: makeProject("old", { updatedAt: 10 }) },
      { id: "new", fileMtime: 2, project: makeProject("new", { updatedAt: 30 }) },
    ]);
    expect(recentsFromIndex(index).map((item) => item.id)).toEqual(["new", "old"]);

    const parsed = parseIndex(JSON.stringify(index));
    expect(parsed && Object.keys(parsed.entries).sort()).toEqual(["new", "old"]);
    expect(parseIndex("not json")).toBeNull();
    expect(parseIndex(JSON.stringify({ version: 9, entries: {} }))).toBeNull();
    const mismatched = parseIndex(
      JSON.stringify({ version: 1, entries: { key: { id: "other", name: "x", updatedAt: 1 } } }),
    );
    expect(mismatched?.entries).toEqual({});
  });

  test("trash retention keeps 29 days, purges from 30 days, and stamps unmarked folders", () => {
    const plan = planTrashPurge(
      [
        { id: "twenty-nine", deletedAt: NOW - 29 * DAY },
        { id: "thirty", deletedAt: NOW - 30 * DAY },
        { id: "thirty-one", deletedAt: NOW - 31 * DAY },
        { id: "unmarked", deletedAt: null },
        { id: "future", deletedAt: NOW + DAY },
      ],
      NOW,
    );
    expect(plan.keep.sort()).toEqual(["future", "twenty-nine"]);
    expect(plan.purge.sort()).toEqual(["thirty", "thirty-one"]);
    expect(plan.stamp).toEqual(["unmarked"]);
  });

  test("trash markers survive a round trip and a corrupt marker counts as missing", () => {
    expect(parseTrashMarker(serializeTrashMarker("a", "A", NOW))).toBe(NOW);
    expect(parseTrashMarker("{broken")).toBeNull();
    expect(parseTrashMarker(null)).toBeNull();
  });
});

test.describe("serialized write queue", () => {
  test("only one write runs at a time and superseded snapshots are never written", async () => {
    const written: string[] = [];
    let active = 0;
    let maxActive = 0;
    const queue = createSessionWriteQueue({
      write: async (project) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        written.push(project.name);
        active -= 1;
        return "written";
      },
    });
    queue.enqueue(makeProject("s1", { name: "v1" }));
    queue.enqueue(makeProject("s1", { name: "v2" }));
    queue.enqueue(makeProject("s1", { name: "v3" }));
    expect(await queue.flush(2_000)).toBe(true);
    expect(written).toEqual(["v1", "v3"]);
    expect(maxActive).toBe(1);
  });

  test("sessions are written in the order they were queued", async () => {
    const written: string[] = [];
    const queue = createSessionWriteQueue({
      write: async (project) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        written.push(project.id);
        return "written";
      },
    });
    queue.enqueue(makeProject("a"));
    queue.enqueue(makeProject("b"));
    expect(await queue.flush(2_000)).toBe(true);
    expect(written).toEqual(["a", "b"]);
  });

  test("flush gives up when a write never finishes", async () => {
    const queue = createSessionWriteQueue({ write: () => new Promise<"written">(() => {}) });
    queue.enqueue(makeProject("stuck"));
    expect(await queue.flush(50)).toBe(false);
  });

  test("a failed write is retried, and flush forces the retry", async () => {
    let attempts = 0;
    const saved: string[] = [];
    const failed: string[] = [];
    const queue = createSessionWriteQueue({
      retryDelayMs: 60_000,
      write: async (project) => {
        attempts += 1;
        if (attempts === 1) throw new Error("disk full");
        saved.push(project.name);
        return "written";
      },
      onFailed: (projectId) => failed.push(projectId),
    });
    queue.enqueue(makeProject("s1"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await queue.flush(2_000)).toBe(true);
    expect(attempts).toBe(2);
    expect(failed).toEqual(["s1"]);
    expect(saved).toEqual(["Lecture s1"]);
  });

  test("a newer snapshot supersedes a failed one instead of retrying the stale copy", async () => {
    const written: string[] = [];
    const queue = createSessionWriteQueue({
      retryDelayMs: 60_000,
      write: async (project) => {
        written.push(project.name);
        if (project.name === "old") throw new Error("transient");
        return "written";
      },
    });
    queue.enqueue(makeProject("s1", { name: "old" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    queue.enqueue(makeProject("s1", { name: "new" }));
    expect(await queue.flush(2_000)).toBe(true);
    expect(written).toEqual(["old", "new"]);
  });

  test("a merge is applied to the session's state when it is written", async () => {
    const written: string[] = [];
    const queue = createSessionWriteQueue({
      write: async (project) => {
        written.push(project.name);
        return "written";
      },
      load: async (projectId) => makeProject(projectId, { name: "from disk" }),
    });
    queue.enqueueMerge("s1", (project) => ({ ...project, name: `${project.name} + result` }));
    expect(await queue.flush(2_000)).toBe(true);
    expect(written).toEqual(["from disk + result"]);
  });

  test("a merge survives a newer snapshot: the merge runs on top of it", async () => {
    const written: string[] = [];
    const queue = createSessionWriteQueue({
      write: async (project) => {
        written.push(project.name);
        return "written";
      },
      load: async (projectId) => makeProject(projectId, { name: "from disk" }),
    });
    queue.enqueueMerge("s1", (project) => ({ ...project, name: `${project.name} + result` }));
    queue.enqueue(makeProject("s1", { name: "edited" }));
    expect(await queue.flush(2_000)).toBe(true);
    expect(written).toEqual(["edited + result"]);
  });

  test("several merges for one session are applied in order", async () => {
    const written: string[] = [];
    const queue = createSessionWriteQueue({
      write: async (project) => {
        written.push(project.name);
        return "written";
      },
      load: async (projectId) => makeProject(projectId, { name: "disk" }),
    });
    queue.enqueueMerge("s1", (project) => ({ ...project, name: `${project.name}+a` }));
    queue.enqueueMerge("s1", (project) => ({ ...project, name: `${project.name}+b` }));
    expect(await queue.flush(2_000)).toBe(true);
    expect(written).toEqual(["disk+a+b"]);
  });

  test("a merge for a session that does not exist is dropped, not written", async () => {
    const written: string[] = [];
    const queue = createSessionWriteQueue({
      write: async (project) => {
        written.push(project.name);
        return "written";
      },
      load: async () => null,
    });
    queue.enqueueMerge("missing", (project) => project);
    expect(await queue.flush(2_000)).toBe(true);
    expect(written).toEqual([]);
  });

  test("a snapshot queued while load() returns null is not wiped by the dropped merge", async () => {
    const written: string[] = [];
    const dropped: string[] = [];
    let releaseLoad!: () => void;
    const loadBlocked = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const queue = createSessionWriteQueue({
      write: async (project) => {
        written.push(project.name);
        return "written";
      },
      load: async () => {
        await loadBlocked;
        return null;
      },
      onDropped: (projectId) => dropped.push(projectId),
    });
    queue.enqueueMerge("s1", (project) => ({ ...project, name: "merged" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    queue.enqueue(makeProject("s1", { name: "fresh snapshot" }));
    releaseLoad();
    expect(await queue.flush(2_000)).toBe(true);
    expect(dropped).toEqual(["s1"]);
    expect(written).toEqual(["fresh snapshot"]);
  });

  test("drop discards a queued snapshot but waits for the write already running", async () => {
    const written: string[] = [];
    const queue = createSessionWriteQueue({
      write: async (project) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        written.push(project.id);
        return "written";
      },
    });
    queue.enqueue(makeProject("a"));
    queue.enqueue(makeProject("b"));
    await queue.drop("b");
    expect(await queue.flush(2_000)).toBe(true);
    expect(written).toEqual(["a"]);
  });

  test("pending() does not double-count an in-flight session", async () => {
    const written: string[] = [];
    let releaseWrite!: () => void;
    const writeBlocked = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const pendingCounts: number[] = [];
    const queue = createSessionWriteQueue({
      write: async (project) => {
        written.push(project.id);
        await writeBlocked;
        return "written";
      },
      onPendingChange: (count) => pendingCounts.push(count),
    });
    const project = makeProject("s1");
    queue.enqueue(project);
    // The write is now in-flight and still present in `latest`.
    expect(queue.pending()).toBe(1);
    for (const c of pendingCounts) {
      expect(c).toBeLessThanOrEqual(1);
    }
    releaseWrite();
    expect(await queue.flush(2_000)).toBe(true);
    expect(queue.pending()).toBe(0);
  });
});

test.describe("session folders on disk", () => {
  test("a save writes gate, transcript and waveform once, and skips unchanged content", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    const project = makeProject("s1", {
      transcriptId: "t1",
      transcript: makeTranscript("สวัสดี"),
      clips: [makeClip("c1")],
    });
    expect(await disk.writeSession(project)).toBe("written");
    expect(fs.files.has(`${ROOT}/s1/session.tafseer`)).toBe(true);
    expect(fs.files.has(`${ROOT}/s1/transcript.json`)).toBe(true);
    expect(fs.files.has(`${ROOT}/s1/peaks.bin`)).toBe(true);

    const writesBefore = fs.writes.length;
    expect(await disk.writeSession(project)).toBe("unchanged");
    expect(fs.writes.length).toBe(writesBefore);
  });

  test("an edit rewrites only the gate, keeps one previous generation, and never creates a second folder", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    const project = makeProject("s1", {
      transcriptId: "t1",
      transcript: makeTranscript("สวัสดี"),
    });
    await disk.writeSession(project);
    const previousGate = fs.text(`${ROOT}/s1/session.tafseer`);

    expect(await disk.writeSession({ ...project, name: "Renamed" })).toBe("written");
    expect(fs.writes.filter((path) => path.endsWith("transcript.json"))).toHaveLength(1);
    expect(fs.text(`${ROOT}/s1/session.tafseer.bak`)).toBe(previousGate);
    expect(await fs.listDir(ROOT)).toEqual([{ name: "s1", isDirectory: true }]);
  });

  test("a new transcript identity rewrites the companions", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    const project = makeProject("s1", { transcriptId: "t1", transcript: makeTranscript("one") });
    await disk.writeSession(project);
    await disk.writeSession({ ...project, transcriptId: "t2", transcript: makeTranscript("two") });
    expect(fs.writes.filter((path) => path.endsWith("transcript.json"))).toHaveLength(2);
  });

  test("edited transcript content rewrites companions even when transcriptId is null", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("s1", { transcriptId: null, transcript: makeTranscript("one") }));
    await disk.writeSession(makeProject("s1", { transcriptId: null, transcript: makeTranscript("two") }));
    expect(fs.writes.filter((path) => path.endsWith("transcript.json"))).toHaveLength(2);
  });

  test("saving a gate whose transcript file is missing keeps its companion pointer", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("s1", { transcriptId: "t1", transcript: makeTranscript("x") }));
    fs.files.delete(`${ROOT}/s1/transcript.json`);
    const loaded = await disk.readSession("s1");
    expect(loaded?.transcriptStatus).toBe("missing");
    expect(loaded?.project.transcript).toBeNull();
    await disk.writeSession({ ...loaded!.project, name: "Edited while missing" });
    const reloaded = await disk.readSession("s1");
    expect(reloaded?.transcriptStatus).toBe("missing");
    expect(reloaded?.project.name).toBe("Edited while missing");
  });

  test("replacing a lecture without a transcript yet clears stale companion pointers", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("s1", { transcriptId: "t1", transcript: makeTranscript("x") }));
    await disk.writeSession(makeProject("s1", { transcriptId: null, transcript: null }));
    const reloaded = await disk.readSession("s1");
    expect(reloaded?.transcriptStatus).toBe("none");
  });

  test("resume restores the transcript and waveform on a cold cache", async () => {
    const fs = new MemoryFs();
    await new SessionDisk(fs, ROOT).writeSession(
      makeProject("s1", { transcriptId: "t1", transcript: makeTranscript("สวัสดี") }),
    );
    const loaded = await new SessionDisk(fs, ROOT).readSession("s1");
    expect(loaded?.source).toBe("gate");
    expect(loaded?.transcriptStatus).toBe("attached");
    expect(loaded?.project.transcript?.segments[0].text).toBe("สวัสดี");
    expect(loaded?.project.transcript?.peaks).toEqual([0.1, 0.5, 0.25, 1].map((value) => Math.fround(value)));
  });

  test("a corrupt gate falls back to the previous generation", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("s1", { name: "First" }));
    await disk.writeSession(makeProject("s1", { name: "Second" }));
    fs.seed(`${ROOT}/s1/session.tafseer`, "{ torn");
    const loaded = await new SessionDisk(fs, ROOT).readSession("s1");
    expect(loaded?.source).toBe("backup");
    expect(loaded?.project.name).toBe("First");
  });

  test("a missing transcript file degrades to a missing-transcript status", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("s1", { transcriptId: "t1", transcript: makeTranscript("x") }));
    fs.files.delete(`${ROOT}/s1/transcript.json`);
    const loaded = await new SessionDisk(fs, ROOT).readSession("s1");
    expect(loaded?.transcriptStatus).toBe("missing");
    expect(loaded?.project.transcript).toBeNull();
    expect(loaded?.project.name).toBe("Lecture s1");
  });

  test("a transcript that belongs to another session is reported as a mismatch", async () => {
    const fs = new MemoryFs();
    await new SessionDisk(fs, ROOT).writeSession(
      makeProject("s1", { transcriptId: "t1", transcript: makeTranscript("x") }),
    );
    fs.seed(`${ROOT}/s1/transcript.json`, serializeTranscript(makeTranscript("y"), "other").text);
    const loaded = await new SessionDisk(fs, ROOT).readSession("s1");
    expect(loaded?.transcriptStatus).toBe("mismatch");
    expect(loaded?.project.transcript).toBeNull();
  });

  test("deleting moves the folder to trash; the purge keeps 29 days and removes 31", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    for (const id of ["recent", "expired", "boundary", "unmarked"]) {
      await disk.writeSession(makeProject(id));
    }
    expect(await disk.trashSession("recent", "Recent", NOW - 29 * DAY)).toBe(true);
    expect(await disk.trashSession("expired", "Expired", NOW - 31 * DAY)).toBe(true);
    expect(await disk.trashSession("boundary", "Boundary", NOW - 30 * DAY)).toBe(true);
    await fs.rename(`${ROOT}/unmarked`, `${ROOT}/trash/unmarked`);

    expect(await disk.readSession("recent")).toBeNull();
    const result = await disk.purgeTrash(NOW);
    expect(result.purged.sort()).toEqual(["boundary", "expired"]);
    expect(result.stamped).toEqual(["unmarked"]);
    expect(fs.files.has(`${ROOT}/trash/recent/session.tafseer`)).toBe(true);
    expect(fs.files.has(`${ROOT}/trash/expired/session.tafseer`)).toBe(false);
  });

  test("the folder scan rebuilds the index and parses only changed gates", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("s1"));
    await disk.writeSession(makeProject("s2"));

    const first = await disk.scanSessions(emptyIndex());
    expect(first.every((item) => item.project !== null)).toBe(true);
    const index = reconcileIndex(emptyIndex(), first);
    expect(recentsFromIndex(index)).toHaveLength(2);

    const second = await disk.scanSessions(index);
    expect(second.every((item) => item.project === null)).toBe(true);

    await disk.writeSession({ ...makeProject("s2"), name: "changed" });
    const third = await disk.scanSessions(index);
    expect(third.find((item) => item.id === "s2")?.project?.name).toBe("changed");
    expect(third.find((item) => item.id === "s1")?.project).toBeNull();

    await fs.remove(`${ROOT}/s1`);
    const fourth = await disk.scanSessions(index);
    expect(reconcileIndex(index, fourth).entries.s1).toBeUndefined();
  });

  test("the folder scan falls back to session.tafseer.bak when the primary gate is corrupt or missing", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("s1", { name: "First" }));
    await disk.writeSession(makeProject("s1", { name: "Second" }));
    fs.seed(`${ROOT}/s1/session.tafseer`, "{ torn");

    const scanned = await disk.scanSessions(emptyIndex());
    const index = reconcileIndex(emptyIndex(), scanned);
    expect(index.entries.s1?.name).toBe("First");
    expect(index.entries.s1?.fileMtime).toBeNull();

    fs.files.delete(`${ROOT}/s1/session.tafseer`);
    const scannedMissing = await disk.scanSessions(emptyIndex());
    expect(scannedMissing.find((item) => item.id === "s1")?.project?.name).toBe("First");
  });

  test("thirty-one sessions stay listed: the index has no eviction", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    for (let number = 0; number < 31; number += 1) {
      await disk.writeSession(makeProject(`session-${number}`, { updatedAt: number }));
    }
    const index = reconcileIndex(emptyIndex(), await disk.scanSessions(emptyIndex()));
    expect(Object.keys(index.entries)).toHaveLength(31);
    expect(fs.files.has(`${ROOT}/session-0/session.tafseer`)).toBe(true);
  });
});

test.describe("legacy migration", () => {
  test("planning keeps the newest copy per session and reports the rest", () => {
    const older = makeProject("s1", { name: "old", updatedAt: 100 });
    const newer = makeProject("s1", { name: "new", updatedAt: 200 });
    const plan = planLegacyMigration([
      legacy("disk:a.tafseer", older),
      legacy("disk:b.tafseer", newer),
      legacy("journal:tafseer.autosave.v1.s1", older, "journal"),
    ]);
    expect(plan.chosen.map((item) => item.project.name)).toEqual(["new"]);
    expect(plan.chosen[0].candidate.source).toBe("disk:b.tafseer");
    expect(plan.superseded.sort()).toEqual(["disk:a.tafseer", "journal:tafseer.autosave.v1.s1"]);
  });

  test("on a tie a disk copy beats a browser-journal copy", () => {
    const project = makeProject("s1", { updatedAt: 100 });
    const plan = planLegacyMigration([legacy("journal:x", project, "journal"), legacy("disk:y", project)]);
    expect(plan.chosen[0].candidate.kind).toBe("disk");
  });

  test("unreadable, corrupt and already-migrated files are reported, not migrated", () => {
    const gate = serializeGate(makeProject("gated"), null, MIGRATED_AT).text;
    const plan = planLegacyMigration([
      { source: "disk:missing", kind: "disk", text: null, readError: "denied" },
      { source: "disk:broken", kind: "disk", text: "{nope" },
      { source: "disk:gate", kind: "disk", text: gate },
    ]);
    expect(plan.chosen).toHaveLength(0);
    expect(plan.unreadable.map((item) => item.source)).toEqual(["disk:missing", "disk:broken", "disk:gate"]);
    expect(plan.unreadable[0].reason).toBe("denied");
    expect(plan.unreadable[2].reason).toBe("already in session format");
  });

  test("migration copies every legacy session, keeps the originals, and is idempotent", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    const withTranscript = makeProject("aaa", {
      transcriptId: "t1",
      transcript: makeTranscript("a"),
      audioPath: "C:/work/audio.wav",
      updatedAt: 10,
    });
    const withoutTranscript = makeProject("ccc", { updatedAt: 30 });
    fs.seed(`${ROOT}/Lecture-aaa.tafseer`, serializeProject(withTranscript));
    fs.seed(`${ROOT}/Lecture-ccc.tafseer`, serializeProject(withoutTranscript));
    fs.seed(`${ROOT}/broken.tafseer`, "{ not json");

    const plan = planLegacyMigration(await disk.readLegacyFolder(ROOT));
    const marker = emptyMarker();
    const report = await runLegacyMigration(plan, marker, migrationPortFor(disk), MIGRATED_AT);
    expect(report.migrated.sort()).toEqual(["aaa", "ccc"]);
    expect(report.failed).toEqual([]);
    expect(report.unreadable.map((item) => item.source)).toEqual([`disk:${ROOT}/broken.tafseer`]);
    expect(report.layoutComplete).toBe(true);
    expect(marker.layoutVersion).toBe(2);

    expect(fs.files.has(`${ROOT}/Lecture-aaa.tafseer`)).toBe(true);
    expect(fs.files.has(`${ROOT}/broken.tafseer`)).toBe(true);
    const loaded = await new SessionDisk(fs, ROOT).readSession("aaa");
    expect(loaded?.transcriptStatus).toBe("attached");
    expect((await new SessionDisk(fs, ROOT).readSession("ccc"))?.transcriptStatus).toBe("none");

    const stored = parseMarker(fs.text(`${ROOT}/storage.json`));
    const writesBefore = fs.writes.length;
    const rerun = await runLegacyMigration(
      planLegacyMigration(await disk.readLegacyFolder(ROOT)),
      stored,
      migrationPortFor(disk),
      MIGRATED_AT,
    );
    expect(rerun.migrated).toEqual([]);
    expect(rerun.kept.sort()).toEqual(["aaa", "ccc"]);
    const sessionWrites = fs.writes.slice(writesBefore).filter((path) => !path.endsWith("storage.json"));
    expect(sessionWrites).toEqual([]);
  });

  test("an interrupted migration resumes without duplicating or losing sessions", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    fs.seed(`${ROOT}/a.tafseer`, serializeProject(makeProject("aaa", { transcriptId: "t1", transcript: makeTranscript("a") })));
    fs.seed(`${ROOT}/b.tafseer`, serializeProject(makeProject("bbb", { transcriptId: "t2", transcript: makeTranscript("b") })));
    const plan = planLegacyMigration(await disk.readLegacyFolder(ROOT));

    let failOnce = true;
    fs.failWrite = (path) => failOnce && path === `${ROOT}/bbb/transcript.json`;
    const firstMarker = emptyMarker();
    const first = await runLegacyMigration(plan, firstMarker, migrationPortFor(disk), MIGRATED_AT);
    expect(first.failed.map((item) => item.projectId)).toEqual(["bbb"]);
    expect(first.layoutComplete).toBe(false);
    expect(firstMarker.layoutVersion).toBeNull();

    failOnce = false;
    const storedMarker = parseMarker(fs.text(`${ROOT}/storage.json`));
    const second = await runLegacyMigration(plan, storedMarker, migrationPortFor(disk), MIGRATED_AT);
    expect(second.kept).toEqual(["aaa"]);
    expect(second.migrated).toEqual(["bbb"]);
    expect(second.layoutComplete).toBe(true);
    expect((await new SessionDisk(fs, ROOT).readSession("bbb"))?.transcriptStatus).toBe("attached");
    expect(fs.files.has(`${ROOT}/a.tafseer`)).toBe(true);
    expect(fs.files.has(`${ROOT}/b.tafseer`)).toBe(true);
  });

  test("custom-folder and journal copies are read as migration candidates", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    fs.seed(`${ROOT}/a.tafseer`, serializeProject(makeProject("aaa")));
    fs.seed("/mem/custom/b.tafseer", serializeProject(makeProject("bbb")));
    const fromRoot = await disk.readLegacyFolder(ROOT);
    const fromCustom = await disk.readLegacyFolder("/mem/custom");
    expect(fromRoot.map((item) => item.source)).toEqual([`disk:${ROOT}/a.tafseer`]);
    expect(fromCustom.map((item) => item.source)).toEqual(["disk:/mem/custom/b.tafseer"]);
    expect(await disk.readLegacyFolder("/mem/missing")).toEqual([]);
  });

  test("legacy originals move to legacy-backup after 30 days, then purge", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    fs.seed(`${ROOT}/old.tafseer`, serializeProject(makeProject("aaa")));
    fs.seed(`${ROOT}/young.tafseer`, serializeProject(makeProject("bbb")));
    fs.seed("/mem/custom/remote.tafseer", serializeProject(makeProject("ccc")));
    fs.setMtime(`${ROOT}/old.tafseer`, NOW - 31 * DAY);
    fs.setMtime(`${ROOT}/young.tafseer`, NOW - 29 * DAY);
    fs.setMtime("/mem/custom/remote.tafseer", NOW - 40 * DAY);

    const first = await disk.retireLegacyFiles([ROOT, "/mem/custom"], NOW);
    expect(first.retired.sort()).toEqual([
      `${ROOT}/legacy-backup/old.tafseer`,
      `${ROOT}/legacy-backup/remote.tafseer`,
    ]);
    expect(fs.files.has(`${ROOT}/old.tafseer`)).toBe(false);
    expect(fs.files.has(`${ROOT}/young.tafseer`)).toBe(true);
    expect(fs.files.has("/mem/custom/remote.tafseer")).toBe(false);
    expect(fs.files.has(`${ROOT}/legacy-backup/old.tafseer`)).toBe(true);

    // A backup is only purged once it has itself aged past the window.
    fs.setMtime(`${ROOT}/legacy-backup/old.tafseer`, NOW - 31 * DAY);
    fs.setMtime(`${ROOT}/legacy-backup/remote.tafseer`, NOW - 10 * DAY);
    const second = await disk.retireLegacyFiles([ROOT], NOW);
    expect(second.purged).toEqual([`${ROOT}/legacy-backup/old.tafseer`]);
    expect(fs.files.has(`${ROOT}/legacy-backup/remote.tafseer`)).toBe(true);
  });

  test("a name collision in legacy-backup does not overwrite the earlier copy", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    fs.seed(`${ROOT}/same.tafseer`, serializeProject(makeProject("aaa")));
    fs.seed(`${ROOT}/legacy-backup/same.tafseer`, "already here");
    fs.setMtime(`${ROOT}/same.tafseer`, NOW - 40 * DAY);
    fs.setMtime(`${ROOT}/legacy-backup/same.tafseer`, NOW - 5 * DAY);
    const result = await disk.retireLegacyFiles([ROOT], NOW);
    expect(result.retired).toEqual([`${ROOT}/legacy-backup/same.${NOW}.tafseer`]);
    expect(fs.text(`${ROOT}/legacy-backup/same.tafseer`)).toBe("already here");
  });

  test("retireLegacyFiles skips unmigrated manual .tafseer files when migratedIds is supplied", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    fs.seed("/mem/custom/migrated.tafseer", serializeProject(makeProject("aaa")));
    fs.seed("/mem/custom/manual-save.tafseer", serializeProject(makeProject("manual-id")));
    fs.setMtime("/mem/custom/migrated.tafseer", NOW - 40 * DAY);
    fs.setMtime("/mem/custom/manual-save.tafseer", NOW - 40 * DAY);

    const result = await disk.retireLegacyFiles(["/mem/custom"], NOW, undefined, new Set(["aaa"]));
    expect(result.retired).toEqual([`${ROOT}/legacy-backup/migrated.tafseer`]);
    expect(fs.files.has("/mem/custom/manual-save.tafseer")).toBe(true);
  });

  test("the scan ignores the trash and legacy-backup folders", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("s1"));
    await disk.writeSession(makeProject("s2"));
    await disk.trashSession("s2", "Two", NOW);
    fs.seed(`${ROOT}/legacy-backup/old.tafseer`, serializeProject(makeProject("old")));
    const scanned = await disk.scanSessions(emptyIndex());
    expect(scanned.map((item) => item.id)).toEqual(["s1"]);
  });

  test("a newer session folder is never overwritten by an older legacy copy", async () => {
    const fs = new MemoryFs();
    const disk = new SessionDisk(fs, ROOT);
    await disk.writeSession(makeProject("nnn", { name: "Edited in the new app", updatedAt: 500 }));
    fs.seed(`${ROOT}/old.tafseer`, serializeProject(makeProject("nnn", { name: "Old legacy", updatedAt: 100 })));

    const report = await runLegacyMigration(
      planLegacyMigration(await disk.readLegacyFolder(ROOT)),
      emptyMarker(),
      migrationPortFor(disk),
      MIGRATED_AT,
    );
    expect(report.kept).toEqual(["nnn"]);
    expect((await disk.readGateProject("nnn"))?.name).toBe("Edited in the new app");
  });
});
