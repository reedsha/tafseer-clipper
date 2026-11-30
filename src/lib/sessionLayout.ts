/**
 * Desktop session store layout (save redesign, phase A).
 *
 * Pure helpers only: file names, the session gate, the transcript companion and
 * the binary waveform codec. Nothing here touches the filesystem or Tauri, so
 * the storage rules are unit-testable.
 *
 *   projects/
 *     index.json, storage.json          rebuildable cache / layout marker
 *     <session-uuid>/
 *       session.tafseer                 gate: all mutable session state
 *       session.tafseer.bak             previous gate (one generation)
 *       transcript.json                 static transcript (words, segments)
 *       peaks.bin                       waveform envelope, Float32 little-endian
 *     trash/<session-uuid>/             deleted sessions, purged after 30 days
 */

import {
  GATE_SCHEMA_VERSION,
  PROJECT_FORMAT,
  normalizeTranscript,
  parseProjectPayload,
} from "./projectFile";
import type { ProjectData, TranscriptData } from "./projectTypes";

export const PROJECTS_DIR_NAME = "projects";
export const GATE_FILE_NAME = "session.tafseer";
export const GATE_BACKUP_FILE_NAME = "session.tafseer.bak";
export const TRANSCRIPT_FILE_NAME = "transcript.json";
export const PEAKS_FILE_NAME = "peaks.bin";
export const INDEX_FILE_NAME = "index.json";
export const STORAGE_FILE_NAME = "storage.json";
export const TRASH_DIR_NAME = "trash";
export const TRASH_MARKER_FILE_NAME = "deleted.json";
/** Where migrated legacy auto-save files go after the downgrade grace period. */
export const LEGACY_BACKUP_DIR_NAME = "legacy-backup";
/** Layout generation written to `storage.json` once migration has completed. */
export const LAYOUT_VERSION = 2;
export const TRANSCRIPT_FORMAT = "tafseer-transcript";
export const TRANSCRIPT_SCHEMA_VERSION = 1;
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const APP_NAME = "Tafseer Clipper";
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export function isSafeSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

/** Joins path segments with the separator the base path already uses. */
export function joinPath(base: string, ...parts: string[]): string {
  const separator = base.includes("\\") ? "\\" : "/";
  let result = base.replace(/[\\/]+$/, "");
  for (const part of parts) result += `${separator}${part}`;
  return result;
}

/** Pointers the gate records so a reader can check the transcript pairing. */
export interface SessionCompanions {
  transcriptId: string | null;
  peakCount: number;
}

export interface GateSerialization {
  /** Full file contents, including the volatile `savedAt` stamp. */
  text: string;
  /** Content key: equal for equal state, independent of `savedAt`. */
  key: string;
}

/** Serialize the gate. The transcript is never inline; it lives beside the gate. */
export function serializeGate(
  project: ProjectData,
  companions: SessionCompanions | null,
  savedAt: string,
): GateSerialization {
  const companionsJson = JSON.stringify(companions);
  // The transcript and the sidecar's scratch audio are never duplicated in the
  // gate: the transcript lives beside it, and `audioPath` is write-only scratch.
  const body = JSON.stringify({ ...project, transcript: null, audioPath: null });
  const text =
    `{"format":${JSON.stringify(PROJECT_FORMAT)},` +
    `"schemaVersion":${GATE_SCHEMA_VERSION},` +
    `"app":${JSON.stringify(APP_NAME)},` +
    `"savedAt":${JSON.stringify(savedAt)},` +
    `"companions":${companionsJson},` +
    `"project":${body}}`;
  return { text, key: `${companionsJson}\n${body}` };
}

export interface ParsedGate {
  project: ProjectData;
  companions: SessionCompanions | null;
}

export function parseGate(text: string): ParsedGate {
  const payload = parseJsonValue(text, "The session file is not valid JSON.");
  return {
    project: parseProjectPayload(payload),
    companions: readCompanions(payload),
  };
}

function readCompanions(payload: unknown): SessionCompanions | null {
  if (!isRecord(payload) || !isRecord(payload.companions)) return null;
  const { transcriptId, peakCount } = payload.companions;
  return {
    transcriptId: typeof transcriptId === "string" ? transcriptId : null,
    peakCount: isCount(peakCount) ? peakCount : 0,
  };
}

/** Waveform envelope as raw Float32 little-endian bytes. */
export function encodePeaks(peaks: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(peaks.length * 4);
  const view = new DataView(bytes.buffer);
  peaks.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return bytes;
}

export function decodePeaks(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Math.floor(bytes.byteLength / 4);
  const peaks: number[] = new Array(count);
  for (let index = 0; index < count; index += 1) {
    peaks[index] = view.getFloat32(index * 4, true);
  }
  return peaks;
}

export interface SerializedTranscript {
  text: string;
  peaks: Uint8Array;
  peakCount: number;
}

/** Serialize the static transcript (no waveform) plus its peaks as binary. */
export function serializeTranscript(
  transcript: TranscriptData,
  transcriptId: string | null,
): SerializedTranscript {
  const peaks = transcript.peaks ?? [];
  const text = JSON.stringify({
    format: TRANSCRIPT_FORMAT,
    schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
    transcriptId,
    hasPeaks: transcript.peaks !== undefined,
    peakCount: peaks.length,
    transcript: {
      language: transcript.language,
      languageProbability: transcript.languageProbability ?? null,
      segments: transcript.segments,
    },
  });
  return { text, peaks: encodePeaks(peaks), peakCount: peaks.length };
}

export interface ParsedTranscript {
  transcriptId: string | null;
  transcript: TranscriptData;
}

/**
 * Rebuild the transcript. A missing or mismatched waveform degrades to "no
 * waveform" instead of failing: the words still load and the waveform banner
 * explains the gap.
 */
export function parseTranscript(text: string, peakBytes: Uint8Array | null): ParsedTranscript {
  const payload = parseJsonValue(text, "The transcript file is not valid JSON.");
  if (!isRecord(payload) || payload.format !== TRANSCRIPT_FORMAT) {
    throw new Error("This is not a Tafseer Clipper transcript file.");
  }
  if (typeof payload.schemaVersion === "number" && payload.schemaVersion > TRANSCRIPT_SCHEMA_VERSION) {
    throw new Error("This transcript was saved by a newer app version.");
  }
  const transcript = normalizeTranscript(payload.transcript);
  if (!transcript) throw new Error("The transcript file has no segments.");
  const peakCount = isCount(payload.peakCount) ? payload.peakCount : 0;
  const peaks =
    payload.hasPeaks === true && peakBytes && peakBytes.byteLength === peakCount * 4
      ? decodePeaks(peakBytes)
      : undefined;
  return {
    transcriptId: typeof payload.transcriptId === "string" ? payload.transcriptId : null,
    transcript: { ...transcript, peaks },
  };
}

function parseJsonValue(text: string, message: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
