/**
 * Desktop API key encryption helper (Windows DPAPI via Tauri commands).
 *
 * Plaintext API keys are never written into `tafseer.settings.v1` on desktop;
 * sealed blobs live in `tafseer.secrets.v1` and are unsealed on boot. In
 * browser / Playwright sessions (`!isDesktopRuntime()`), all helpers are no-ops
 * so plain browser state behaves unchanged.
 */

import { isDesktopRuntime } from "./projectFile";

const SECRETS_STORAGE_KEY = "tafseer.secrets.v1";
const SETTINGS_STORAGE_KEY = "tafseer.settings.v1";

interface SealedSecretsRecord {
  cloudApiKey?: string;
  cloudSttApiKey?: string;
}

export interface DesktopSecrets {
  cloudApiKey: string;
  cloudSttApiKey: string;
}

let persistSeq = 0;
let persistChain: Promise<boolean> = Promise.resolve(true);
let legacySnapshot: {
  cloudApiKey: string;
  cloudSttApiKey: string;
  hasLegacyInSettings: boolean;
} | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function protectSecret(plaintext: string): Promise<string> {
  if (!plaintext) return "";
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("protect_secret", { plaintext });
}

async function unprotectSecret(
  ciphertext: string,
): Promise<{ ok: true; value: string } | { ok: false }> {
  if (!ciphertext) return { ok: true, value: "" };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return { ok: true, value: await invoke<string>("unprotect_secret", { ciphertext }) };
  } catch (error) {
    console.warn("Could not unseal a saved API key; leaving the sealed value intact.", error);
    return { ok: false };
  }
}

function readLegacyPlaintextKeys(): {
  cloudApiKey: string;
  cloudSttApiKey: string;
  hasLegacyInSettings: boolean;
} {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { cloudApiKey: "", cloudSttApiKey: "", hasLegacyInSettings: false };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.state)) {
      return { cloudApiKey: "", cloudSttApiKey: "", hasLegacyInSettings: false };
    }
    const cloud = isRecord(parsed.state.cloud) ? parsed.state.cloud : null;
    const cloudStt = isRecord(parsed.state.cloudStt) ? parsed.state.cloudStt : null;
    const cloudApiKey = typeof cloud?.apiKey === "string" ? cloud.apiKey : "";
    const cloudSttApiKey = typeof cloudStt?.apiKey === "string" ? cloudStt.apiKey : "";
    return {
      cloudApiKey,
      cloudSttApiKey,
      hasLegacyInSettings: cloudApiKey.length > 0 || cloudSttApiKey.length > 0,
    };
  } catch {
    return { cloudApiKey: "", cloudSttApiKey: "", hasLegacyInSettings: false };
  }
}

/**
 * Snapshot legacy plaintext keys before Zustand `persist` can rewrite
 * `tafseer.settings.v1` through `partialize`.
 */
export function captureLegacyPlaintextKeysOnce(): void {
  if (legacySnapshot !== null || !isDesktopRuntime()) return;
  legacySnapshot = readLegacyPlaintextKeys();
}

function scrubLegacyPlaintextKeys(): void {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.state)) return;
    let changed = false;
    if (isRecord(parsed.state.cloud) && parsed.state.cloud.apiKey) {
      parsed.state.cloud.apiKey = "";
      changed = true;
    }
    if (isRecord(parsed.state.cloudStt) && parsed.state.cloudStt.apiKey) {
      parsed.state.cloudStt.apiKey = "";
      changed = true;
    }
    if (changed) {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(parsed));
    }
  } catch {
    /* Ignore malformed or restricted storage. */
  }
}

/** Seal and persist both API keys in `tafseer.secrets.v1` on desktop. */
export function persistDesktopSecrets(
  cloudApiKey: string,
  cloudSttApiKey: string,
): Promise<boolean> {
  if (!isDesktopRuntime()) return Promise.resolve(true);
  const seq = ++persistSeq;
  const run = persistChain.then(async () => {
    try {
      const [sealedCloud, sealedStt] = await Promise.all([
        protectSecret(cloudApiKey),
        protectSecret(cloudSttApiKey),
      ]);
      if (seq !== persistSeq) return true;
      if (!sealedCloud && !sealedStt) {
        localStorage.removeItem(SECRETS_STORAGE_KEY);
        return true;
      }
      const payload: SealedSecretsRecord = {};
      if (sealedCloud) payload.cloudApiKey = sealedCloud;
      if (sealedStt) payload.cloudSttApiKey = sealedStt;
      localStorage.setItem(SECRETS_STORAGE_KEY, JSON.stringify(payload));
      return true;
    } catch (error) {
      console.warn("Could not seal API keys; keeping runtime copy in memory only.", error);
      return false;
    }
  });
  persistChain = run;
  return run;
}

/**
 * Load DPAPI-sealed API keys on desktop boot, migrating any legacy plaintext
 * keys left in `tafseer.settings.v1` and scrubbing the plaintext copy only
 * after sealing succeeds.
 */
export async function loadDesktopSecrets(): Promise<{
  secrets: DesktopSecrets;
  migrated: boolean;
}> {
  if (!isDesktopRuntime()) {
    return { secrets: { cloudApiKey: "", cloudSttApiKey: "" }, migrated: false };
  }

  captureLegacyPlaintextKeysOnce();
  let stored: SealedSecretsRecord = {};
  try {
    const raw = localStorage.getItem(SECRETS_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) {
        stored = {
          cloudApiKey: typeof parsed.cloudApiKey === "string" ? parsed.cloudApiKey : "",
          cloudSttApiKey: typeof parsed.cloudSttApiKey === "string" ? parsed.cloudSttApiKey : "",
        };
      }
    }
  } catch {
    stored = {};
  }

  const [sealedCloudRes, sealedSttRes] = await Promise.all([
    unprotectSecret(stored.cloudApiKey ?? ""),
    unprotectSecret(stored.cloudSttApiKey ?? ""),
  ]);
  const legacy = legacySnapshot ?? readLegacyPlaintextKeys();
  const sealedCloudPlain = sealedCloudRes.ok ? sealedCloudRes.value : "";
  const sealedSttPlain = sealedSttRes.ok ? sealedSttRes.value : "";
  const unsealFailed = !sealedCloudRes.ok || !sealedSttRes.ok;

  const secrets: DesktopSecrets = {
    cloudApiKey: sealedCloudPlain || legacy.cloudApiKey,
    cloudSttApiKey: sealedSttPlain || legacy.cloudSttApiKey,
  };

  const needsSeal =
    !unsealFailed &&
    ((!stored.cloudApiKey && Boolean(legacy.cloudApiKey)) ||
      (!stored.cloudSttApiKey && Boolean(legacy.cloudSttApiKey)));
  let sealedOk = !needsSeal;
  if (needsSeal) {
    sealedOk = await persistDesktopSecrets(secrets.cloudApiKey, secrets.cloudSttApiKey);
  }
  if (legacy.hasLegacyInSettings && sealedOk && !unsealFailed) {
    scrubLegacyPlaintextKeys();
    legacySnapshot = { cloudApiKey: "", cloudSttApiKey: "", hasLegacyInSettings: false };
  }

  return {
    secrets,
    migrated: (needsSeal && sealedOk) || (legacy.hasLegacyInSettings && sealedOk && !unsealFailed),
  };
}
