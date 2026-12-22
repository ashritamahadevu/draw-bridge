import * as fs from "node:fs";
import * as path from "node:path";

export const KEY_PROVIDERS = ["openai", "anthropic", "gemini"] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

export type SetupRecord = {
  updatedAt: number;
  completed: boolean;
  skipped: boolean;
  installHooks: boolean;
  enabled: boolean;
  charThreshold: number;
  minAnswerLength: number;
  provider: string;
  model: string;
  gradingMode: string;
  nonCriticalPassFraction: number;
  maxFollowups: number;
  checkPreset: string;
  preferredLanguage: string;
  strictness: string;
  examDate: string;
  interviewDate: string;
};

const PROVIDERS = new Set(["openai", "anthropic", "gemini", "ollama", "claude-cli", "cursor-cli", "codex-cli", "gemini-cli", "copilot-cli"]);
const PRESETS = new Set(["quick", "standard", "deep"]);
const STRICTNESS = new Set(["lenient", "standard", "strict"]);
const GRADING = new Set(["free-text", "multiple-choice"]);

export function defaultSetup(): SetupRecord {
  return {
    updatedAt: 0,
    completed: false,
    skipped: false,
    installHooks: false,
    enabled: true,
    charThreshold: 200,
    minAnswerLength: 15,
    provider: "openai",
    model: "",
    gradingMode: "free-text",
    nonCriticalPassFraction: 0.5,
    maxFollowups: 3,
    checkPreset: "standard",
    preferredLanguage: "",
    strictness: "standard",
    examDate: "",
    interviewDate: "",
  };
}

function setupPath(directory: string): string {
  return path.join(directory, "setup.json");
}

function keysPath(directory: string): string {
  return path.join(directory, "provider-keys.json");
}

export function readSetup(directory: string): SetupRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(setupPath(directory), "utf8")) as unknown;
    return isSetupRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeSetup(directory: string, record: SetupRecord): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = setupPath(directory);
  fs.writeFileSync(target, JSON.stringify(record), { mode: 0o600 });
}

export function isSetupRecord(value: unknown): value is SetupRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt)
    && typeof row.completed === "boolean"
    && typeof row.skipped === "boolean"
    && typeof row.installHooks === "boolean"
    && typeof row.enabled === "boolean"
    && typeof row.charThreshold === "number" && row.charThreshold >= 1
    && typeof row.minAnswerLength === "number" && row.minAnswerLength >= 0
    && typeof row.provider === "string" && PROVIDERS.has(row.provider)
    && typeof row.model === "string" && row.model.length <= 200
    && typeof row.gradingMode === "string" && GRADING.has(row.gradingMode)
    && typeof row.nonCriticalPassFraction === "number" && row.nonCriticalPassFraction >= 0 && row.nonCriticalPassFraction <= 1
    && typeof row.maxFollowups === "number" && row.maxFollowups >= 1
    && typeof row.checkPreset === "string" && PRESETS.has(row.checkPreset)
    && typeof row.preferredLanguage === "string" && row.preferredLanguage.length <= 200
    && typeof row.strictness === "string" && STRICTNESS.has(row.strictness)
    && typeof row.examDate === "string" && row.examDate.length <= 200
    && typeof row.interviewDate === "string" && row.interviewDate.length <= 200;
}

function readKeyMap(directory: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(keysPath(directory), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const provider of KEY_PROVIDERS) {
      const value = (parsed as Record<string, unknown>)[provider];
      if (typeof value === "string" && value.trim()) out[provider] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function keyPresence(directory: string): Record<KeyProvider, boolean> {
  const keys = readKeyMap(directory);
  return {
    openai: !!keys.openai,
    anthropic: !!keys.anthropic,
    gemini: !!keys.gemini,
  };
}

/** Extension-only. The dashboard renderer must not call this. */
export function readProviderKeys(directory: string): Record<string, string> {
  return readKeyMap(directory);
}

export function writeProviderKey(directory: string, provider: string, key: string): void {
  if (!KEY_PROVIDERS.includes(provider as KeyProvider)) throw new Error("Unknown key provider");
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 500) throw new Error("Invalid API key");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const next = { ...readKeyMap(directory), [provider]: trimmed };
  fs.writeFileSync(keysPath(directory), JSON.stringify(next), { mode: 0o600 });
}

export function setupAsSettings(record: SetupRecord): Record<string, unknown> {
  return {
    schemaVersion: 1,
    type: "settings.updated",
    eventId: "settings",
    installationId: "setup",
    occurredAt: record.updatedAt,
    updatedAt: record.updatedAt,
    enabled: record.enabled,
    charThreshold: record.charThreshold,
    minAnswerLength: record.minAnswerLength,
    provider: record.provider,
    model: record.model,
    gradingMode: record.gradingMode,
    nonCriticalPassFraction: record.nonCriticalPassFraction,
    maxFollowups: record.maxFollowups,
    checkPreset: record.checkPreset,
    agentPause: true,
    preferredLanguage: record.preferredLanguage,
    strictness: record.strictness,
    examDate: record.examDate,
    interviewDate: record.interviewDate,
  };
}
