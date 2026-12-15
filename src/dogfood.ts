import * as fs from "node:fs";
import * as path from "node:path";
import { guardDirectory } from "./agentProtocol";

export const DOGFOOD_REPO = "ashritamahadevu/convergent-collector-app";
export const DOGFOOD_LABEL = "dogfood";
const MAX_EVENTS = 5;

export type DogfoodSettings = {
  enabled: boolean;
  charThreshold: number;
  minAnswerLength: number;
  provider: string;
  model: string;
  gradingMode: string;
  nonCriticalPassFraction: number;
  mode: string;
  walkthroughFileThreshold: number;
  walkthroughLineThreshold: number;
  maxFollowups: number;
  agentPause: boolean;
  checkPreset: string;
};

export type DogfoodEvent = {
  timestamp: number;
  source: string;
  outcome: string;
  language: string;
  conceptTags: string[];
  filePath?: string;
};

export type DogfoodSnapshot = {
  extensionVersion: string;
  editor: string;
  editorVersion: string;
  os: string;
  settings: DogfoodSettings;
};

export type DogfoodPacket = DogfoodSnapshot & {
  events: DogfoodEvent[];
};

type ConfigGet = {
  get<T>(section: string, defaultValue: T): T | undefined;
};

export function dogfoodFilePath(homeDir: string): string {
  return path.join(guardDirectory(homeDir), "dogfood.json");
}

function clip(value: unknown, max: number): string {
  if (typeof value !== "string") {
    return "";
  }
  return value.replace(/[\r\n]/g, " ").trim().slice(0, max);
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** A workspace-relative path, or nothing. Absolute paths and parent traversals stay out. */
export function workspaceRelativePath(filePath: string | undefined, roots: string[]): string | undefined {
  if (!filePath || !filePath.trim()) {
    return undefined;
  }
  const trimmed = filePath.trim();
  const portable = trimmed.replace(/\\/g, "/");
  const absolute = path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(portable) || /^[a-zA-Z]:/.test(portable);
  if (!absolute) {
    return safeRelative(portable);
  }
  for (const root of roots) {
    if (!root) {
      continue;
    }
    const rel = path.relative(root, trimmed);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      continue;
    }
    return safeRelative(rel.replace(/\\/g, "/"));
  }
  return undefined;
}

function safeRelative(portable: string): string | undefined {
  const normalized = portable.replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
  if (!normalized || normalized.length > 240 || normalized.split("/").includes("..")) {
    return undefined;
  }
  if (path.win32.isAbsolute(normalized) || path.posix.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function readDogfoodSettings(config: ConfigGet): DogfoodSettings {
  const preset = clip(config.get("checkPreset", "standard"), 40);
  return {
    enabled: config.get<boolean>("enabled", true) !== false,
    charThreshold: finiteNumber(config.get("charThreshold", 200), 200),
    minAnswerLength: finiteNumber(config.get("minAnswerLength", 15), 15),
    provider: clip(config.get("provider", "openai"), 40) || "openai",
    model: clip(config.get("model", ""), 80),
    gradingMode: clip(config.get("gradingMode", "free-text"), 40) || "free-text",
    nonCriticalPassFraction: finiteNumber(config.get("nonCriticalPassFraction", 0.5), 0.5),
    mode: clip(config.get("mode", "auto"), 40) || "auto",
    walkthroughFileThreshold: finiteNumber(config.get("walkthroughFileThreshold", 7), 7),
    walkthroughLineThreshold: finiteNumber(config.get("walkthroughLineThreshold", 500), 500),
    maxFollowups: finiteNumber(config.get("maxFollowups", 3), 3),
    agentPause: config.get<boolean>("agentPause", true) !== false,
    checkPreset: preset === "quick" || preset === "deep" ? preset : "standard",
  };
}

function snapshotFrom(raw: unknown, fallback: DogfoodSnapshot): DogfoodSnapshot {
  const row = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const settings = row.settings && typeof row.settings === "object"
    ? readDogfoodSettings({
      get(section, defaultValue) {
        const value = (row.settings as Record<string, unknown>)[section];
        return (value === undefined ? defaultValue : value) as typeof defaultValue;
      },
    })
    : fallback.settings;
  return {
    extensionVersion: clip(row.extensionVersion, 40) || fallback.extensionVersion,
    editor: clip(row.editor, 40) || fallback.editor,
    editorVersion: clip(row.editorVersion, 40) || fallback.editorVersion,
    os: clip(row.os, 40) || fallback.os,
    settings,
  };
}

function eventFrom(raw: unknown): DogfoodEvent | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const row = raw as Record<string, unknown>;
  const source = clip(row.source, 40);
  const outcome = clip(row.outcome, 40);
  if (!source || !outcome) {
    return undefined;
  }
  const tags = Array.isArray(row.conceptTags)
    ? row.conceptTags
      .filter((tag): tag is string => typeof tag === "string")
      .map((tag) => clip(tag, 80))
      .filter((tag) => tag.length > 0)
      .slice(0, 12)
    : [];
  const filePath = typeof row.filePath === "string" ? safeRelative(row.filePath) : undefined;
  const timestamp = typeof row.timestamp === "number" && Number.isFinite(row.timestamp) ? row.timestamp : Date.now();
  return {
    timestamp,
    source,
    outcome,
    language: clip(row.language, 40),
    conceptTags: tags,
    ...(filePath ? { filePath } : {}),
  };
}

export function loadDogfoodPacket(filePath: string, fallback: DogfoodSnapshot): DogfoodPacket | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const row = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  const events = Array.isArray(row.events)
    ? row.events.map(eventFrom).filter((event): event is DogfoodEvent => event !== undefined).slice(-MAX_EVENTS)
    : [];
  return { ...snapshotFrom(parsed, fallback), events };
}

export function recordDogfoodCheck(filePath: string, snapshot: DogfoodSnapshot, event: DogfoodEvent): DogfoodPacket {
  const cleanSnapshot = snapshotFrom(snapshot, snapshot);
  const cleanEvent = eventFrom(event);
  const previous = loadDogfoodPacket(filePath, cleanSnapshot);
  const events = [...(previous?.events ?? []), ...(cleanEvent ? [cleanEvent] : [])].slice(-MAX_EVENTS);
  const packet: DogfoodPacket = { ...cleanSnapshot, events };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(packet, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return packet;
}

export function issueTitle(sentence: string): string {
  const line = sentence.replace(/\s+/g, " ").trim();
  const clipped = line.length > 72 ? line.slice(0, 69) + "..." : line;
  return "Dogfood: " + (clipped || "problem while testing");
}

export function issueBody(packet: DogfoodPacket | undefined, sentence: string): string {
  const what = sentence.replace(/\s+/g, " ").trim().slice(0, 2000) || "No description.";
  const lines = [
    "## What happened",
    "",
    what,
    "",
    "## Environment",
    "",
  ];
  if (!packet) {
    lines.push("No recent check was recorded.", "");
    return lines.join("\n");
  }
  lines.push(
    "- Extension: " + (packet.extensionVersion || "unknown"),
    "- Editor: " + [packet.editor, packet.editorVersion].filter(Boolean).join(" "),
    "- OS: " + (packet.os || "unknown"),
    "",
    "## Settings",
    "",
  );
  const settings = packet.settings;
  const settingLines: [string, string | number | boolean][] = [
    ["enabled", settings.enabled],
    ["mode", settings.mode],
    ["provider", settings.provider],
    ["model", settings.model || "(default)"],
    ["gradingMode", settings.gradingMode],
    ["charThreshold", settings.charThreshold],
    ["minAnswerLength", settings.minAnswerLength],
    ["nonCriticalPassFraction", settings.nonCriticalPassFraction],
    ["walkthroughFileThreshold", settings.walkthroughFileThreshold],
    ["walkthroughLineThreshold", settings.walkthroughLineThreshold],
    ["maxFollowups", settings.maxFollowups],
    ["agentPause", settings.agentPause],
    ["checkPreset", settings.checkPreset],
  ];
  for (const [key, value] of settingLines) {
    lines.push("- " + key + ": " + String(value));
  }
  lines.push("", "## Recent checks", "");
  if (packet.events.length === 0) {
    lines.push("No recent check was recorded.");
  } else {
    for (const event of packet.events) {
      const when = Number.isFinite(event.timestamp) ? new Date(event.timestamp).toISOString() : "unknown time";
      const tags = event.conceptTags.length > 0 ? event.conceptTags.join(", ") : "no tags";
      const where = event.filePath ?? "(no path)";
      lines.push("- " + [when, event.source, event.outcome, event.language || "unknown language", where, tags].join(" · "));
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function ghIssueArgs(opts: { title: string; label: boolean }): string[] {
  const args = ["issue", "create", "--repo", DOGFOOD_REPO, "--title", opts.title, "--body-file", "-"];
  if (opts.label) {
    args.push("--label", DOGFOOD_LABEL);
  }
  return args;
}

export function shouldRetryWithoutLabel(stderr: string): boolean {
  return /label/i.test(stderr) && /not found|does not exist|could not add|unknown label/i.test(stderr);
}

export function needsBrowserIssue(stderr: string, missing: boolean): boolean {
  if (missing) {
    return true;
  }
  return /gh auth login|authentication required|HTTP 401|not logged in/i.test(stderr);
}
