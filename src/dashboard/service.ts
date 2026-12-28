import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DashboardOutbox } from "./outbox";
import {
  isRelativePath,
  isSettingsEvent,
  localEndpoint,
  type CheckOutcome,
  type CheckShape,
  type CommitEvent,
  type DashboardEvent,
  type FileEdgesEvent,
  type FileEvent,
  type MasteryEvent,
  type PrepQuestion,
  type PrepSetEvent,
  type ProfileEvent,
  type RecallEvent,
  type ReviewEvent,
  type SettingsEvent,
} from "./protocol";
import type { RecallCard } from "../types";
import { commitExists, listCommitsSince, readCommit, readGitSnapshot, readHead } from "./git";

const SECRET = "comprehensionGuard.desktopToken";
const ENDPOINT = "comprehensionGuard.desktopEndpoint";
const LAST_SYNC = "comprehensionGuard.desktopLastSyncedAt";
const SETTINGS_AT = "comprehensionGuard.desktopSettingsUpdatedAt";
const SETUP_AT = "comprehensionGuard.desktopSetupUpdatedAt";
const PROFILE_KEY = "comprehensionGuard.profile";
const GIT_HEAD = "comprehensionGuard.gitHead.";
const services = new WeakMap<vscode.ExtensionContext, DashboardOutbox>();
const enabled = () => vscode.workspace.getConfiguration("comprehensionGuard").get<boolean>("desktopSyncEnabled", true);
const DEFAULT_DESKTOP_ENDPOINT = "http://127.0.0.1:43821";

/** Where the desktop app keeps its port and pairing token. Tests point this away from the real one. */
function desktopDataDir(): string {
  return process.env.DRAWBRIDGE_DATA_DIR ?? path.join(os.homedir(), ".drawbridge");
}

async function desktopPort(): Promise<string> {
  if (process.env.DRAWBRIDGE_PORT) return process.env.DRAWBRIDGE_PORT;
  try {
    const raw = (await fs.readFile(path.join(desktopDataDir(), "backend-port"), "utf8")).trim();
    if (/^\d+$/.test(raw)) return raw;
  } catch {
    // The backend has not published a port yet.
  }
  return "43821";
}

async function dashboardAccepts(endpoint: string, token: string): Promise<boolean> {
  try {
    const response = await fetch(localEndpoint(endpoint) + "/v1/status", {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function readPairingToken(): Promise<string> {
  try {
    const token = (await fs.readFile(path.join(desktopDataDir(), "pairing-token"), "utf8")).trim();
    return /^[a-f0-9]{64}$/.test(token) ? token : "";
  } catch {
    return "";
  }
}

export async function tryAutoPairDesktop(context: vscode.ExtensionContext): Promise<"already" | "connected" | "waiting" | "unavailable"> {
  if (vscode.env.remoteName) return "unavailable";
  let storedToken = await context.secrets.get(SECRET);
  if (!storedToken) {
    const paired = await readPairingToken();
    if (paired) {
      await context.secrets.store(SECRET, paired);
      storedToken = paired;
    }
  }
  const stored = context.globalState.get<string>(ENDPOINT);
  const link = await connection(context, true);
  if (!link) return (storedToken || await readPairingToken()) ? "waiting" : "unavailable";
  const already = Boolean(storedToken && stored === link.endpoint);
  if (!already) {
    await vscode.workspace.getConfiguration("comprehensionGuard").update("desktopSyncEnabled", true, vscode.ConfigurationTarget.Global);
  }
  await flush(context);
  return already ? "already" : "connected";
}
let suppressSettingsPush = false;

function outbox(context: vscode.ExtensionContext): DashboardOutbox {
  let result = services.get(context);
  if (!result) {
    result = new DashboardOutbox(path.join(context.globalStorageUri.fsPath, "dashboard-outbox"));
    services.set(context, result);
  }
  return result;
}
async function connection(context: vscode.ExtensionContext, pairing = false) {
  if ((!enabled() && !pairing) || vscode.env.remoteName) return null;
  const token = await context.secrets.get(SECRET);
  if (!token) return null;
  const stored = context.globalState.get<string>(ENDPOINT);
  const published = localEndpoint("http://127.0.0.1:" + await desktopPort());
  const candidates = [...new Set([stored, published].filter((value): value is string => typeof value === "string" && value.length > 0))];
  for (const endpoint of candidates) {
    if (!(await dashboardAccepts(endpoint, token))) continue;
    if (stored !== endpoint) await context.globalState.update(ENDPOINT, endpoint);
    return { token, endpoint };
  }
  return stored ? { token, endpoint: stored } : null;
}
async function flush(context: vscode.ExtensionContext): Promise<void> {
  const box = outbox(context);
  await box.flush(() => connection(context));
  if (box.lastSyncedAt !== null) await context.globalState.update(LAST_SYNC, box.lastSyncedAt);
  await pullSettings(context);
  await pullSetup(context);
}

function installationId(context: vscode.ExtensionContext): string {
  return createHash("sha256").update(context.globalStorageUri.toString()).digest("hex");
}

function projectOf(filePath?: string): { id: string; name: string; relative: string | null; folderPath: string | null } {
  const file = filePath ? vscode.Uri.file(filePath) : undefined;
  const folder = file ? vscode.workspace.getWorkspaceFolder?.(file) : vscode.workspace.workspaceFolders?.[0];
  const projectKey = folder?.uri.toString() ?? "unassigned";
  const relative = folder && filePath
    ? path.relative(folder.uri.fsPath, filePath).replace(/\\/g, "/")
    : filePath?.replace(/\\/g, "/") ?? null;
  const safe = relative && isRelativePath(relative) ? relative : null;
  return {
    id: createHash("sha256").update(projectKey).digest("hex"),
    name: folder?.name ?? "Unassigned",
    relative: safe,
    folderPath: folder?.uri.fsPath ?? null,
  };
}

function projectForFolder(folder: vscode.WorkspaceFolder): { id: string; name: string; folderPath: string } {
  return {
    id: createHash("sha256").update(folder.uri.toString()).digest("hex"),
    name: folder.name,
    folderPath: folder.uri.fsPath,
  };
}

/** Save locally before returning; network delivery is background work. */
async function enqueueDashboard(context: vscode.ExtensionContext, event: DashboardEvent): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  try {
    const box = outbox(context);
    await box.enqueue(event);
    void flush(context).catch(() => {});
  } catch (e) {
    void vscode.window.showWarningMessage("Dashboard sync could not save this update: " + (e instanceof Error ? e.message : "storage error"));
  }
}

export async function recordReview(
  context: vscode.ExtensionContext,
  input: {
    eventId: string;
    timestamp: number;
    concepts: string[];
    topic?: string;
    question: string;
    answer: string;
    feedback: string;
    misconception: string;
    outcome: CheckOutcome;
    score: number | null;
    source: string;
    mode: string;
    goal?: ReviewEvent["goal"];
    shape?: CheckShape;
    groupId?: string;
    filePath?: string;
    retries: number;
    masteryAfter?: number;
  },
): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  const project = projectOf(input.filePath);
  const git = project.folderPath ? await readGitSnapshot(project.folderPath) : null;
  const event: ReviewEvent = {
    schemaVersion: 1,
    type: "review.recorded",
    eventId: input.eventId,
    installationId: installationId(context),
    occurredAt: input.timestamp,
    project: { id: project.id, name: project.name },
    concepts: input.concepts,
    topic: input.topic ?? "",
    question: input.question,
    answer: input.answer,
    feedback: input.feedback,
    misconception: input.misconception,
    outcome: input.outcome,
    score: input.score,
    source: input.source,
    mode: input.mode,
    ...(input.goal ? { goal: input.goal } : {}),
    shape: input.shape ?? "general",
    groupId: input.groupId ?? input.eventId,
    filePath: project.relative,
    retries: input.retries,
    masteryAfter: input.masteryAfter ?? null,
    ...(git ? { git } : {}),
  };
  await enqueueDashboard(context, event);
  await syncCommits(context);
}

async function syncCommits(context: vscode.ExtensionContext): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const project = projectForFolder(folder);
    const head = await readHead(project.folderPath);
    if (!head) continue;
    const key = GIT_HEAD + project.id;
    const previous = context.globalState.get<string>(key);
    if (!previous) {
      await context.globalState.update(key, head);
      continue;
    }
    if (previous === head) continue;
    const known = await commitExists(project.folderPath, previous);
    const commits = known
      ? await listCommitsSince(project.folderPath, previous, head)
      : [await readCommit(project.folderPath, head)].filter((commit) => commit !== null);
    for (const commit of commits) {
      const event: CommitEvent = {
        schemaVersion: 1,
        type: "commit.recorded",
        eventId: createHash("sha256").update(project.id + ":" + commit.commit).digest("hex").slice(0, 32),
        installationId: installationId(context),
        occurredAt: commit.occurredAt,
        project: { id: project.id, name: project.name },
        commit: commit.commit,
        parent: commit.parent,
        parentAt: commit.parentAt,
        branch: commit.branch,
        subject: commit.subject,
        files: commit.files,
      };
      await enqueueDashboard(context, event);
    }
    await context.globalState.update(key, head);
  }
}

export async function recordMastery(
  context: vscode.ExtensionContext,
  row: { concept: string; mastery: number; elo: number; attempts: number; lastSeen: number },
): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  const event: MasteryEvent = {
    schemaVersion: 1,
    type: "mastery.updated",
    eventId: "mastery-" + createHash("sha256").update(row.concept).digest("hex").slice(0, 24),
    installationId: installationId(context),
    occurredAt: row.lastSeen,
    concept: row.concept,
    mastery: row.mastery,
    elo: row.elo,
    attempts: row.attempts,
    lastSeen: row.lastSeen,
  };
  await enqueueDashboard(context, event);
}

export async function recordRecallCard(
  context: vscode.ExtensionContext,
  row: RecallCard,
): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  const { target } = row;
  // Listed field by field: the card also holds the local folder, which stays on this computer.
  const event: RecallEvent = {
    schemaVersion: 1,
    type: "recall.updated",
    eventId: "recall-" + createHash("sha256").update(target?.cardId ?? (row.topic || row.concept)).digest("hex").slice(0, 24),
    installationId: installationId(context),
    occurredAt: row.lastReview || row.dueAt,
    concept: row.concept,
    ...(row.topic ? { topic: row.topic.slice(0, 200) } : {}),
    ...(target ? {
      cardId: target.cardId,
      filePath: target.filePath,
      project: { id: createHash("sha256").update(target.projectUri).digest("hex"), name: target.projectName },
      ...(vscode.env.uriScheme ? { editor: vscode.env.uriScheme } : {}),
    } : {}),
    ...(row.retired ? { retired: true } : {}),
    ease: row.ease,
    intervalDays: row.intervalDays,
    repetitions: row.repetitions,
    dueAt: row.dueAt,
    stability: row.stability,
    difficulty: row.difficulty,
    lastReview: row.lastReview,
  };
  await enqueueDashboard(context, event);
}

export async function recordFile(
  context: vscode.ExtensionContext,
  row: {
    path: string;
    concepts: string[];
    topic?: string;
    passed: boolean;
    aiWritten: boolean;
    core?: boolean;
    complexity?: number;
    centrality?: number;
    updatedAt: number;
  },
): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  const relative = projectOf(row.path).relative;
  if (!relative) return;
  const project = projectOf(row.path);
  const event: FileEvent = {
    schemaVersion: 1,
    type: "file.updated",
    eventId: "file-" + createHash("sha256").update(project.id + "\0" + relative).digest("hex").slice(0, 24),
    installationId: installationId(context),
    occurredAt: row.updatedAt,
    path: relative,
    project: { id: project.id, name: project.name },
    concepts: row.concepts,
    topic: row.topic ?? "",
    passed: row.passed,
    aiWritten: row.aiWritten,
    core: row.core ?? false,
    complexity: row.complexity ?? null,
    centrality: row.centrality ?? null,
    updatedAt: row.updatedAt,
  };
  await enqueueDashboard(context, event);
}

export async function recordFileEdges(
  context: vscode.ExtensionContext,
  fromPath: string,
  edges: { toPath: string; kind: "call" | "import" }[],
): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  const owner = projectOf(fromPath);
  const from = owner.relative;
  if (!from) return;
  const mapped = edges
    .map((edge) => {
      const target = projectOf(edge.toPath);
      return target.id === owner.id ? { toPath: target.relative, kind: edge.kind } : { toPath: null, kind: edge.kind };
    })
    .filter((edge): edge is { toPath: string; kind: "call" | "import" } => !!edge.toPath && edge.toPath !== from);
  const event: FileEdgesEvent = {
    schemaVersion: 1,
    type: "file.edges",
    eventId: "edges-" + createHash("sha256").update(owner.id + "\0" + from).digest("hex").slice(0, 24),
    installationId: installationId(context),
    occurredAt: Date.now(),
    fromPath: from,
    edges: mapped,
    project: { id: owner.id, name: owner.name },
  };
  await enqueueDashboard(context, event);
}

export async function recordProfile(
  context: vscode.ExtensionContext,
  row: { examDate?: string; interviewDate?: string; preferredLanguage?: string; strictness?: string },
): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  const event: ProfileEvent = {
    schemaVersion: 1,
    type: "profile.updated",
    eventId: "profile",
    installationId: installationId(context),
    occurredAt: Date.now(),
    examDate: row.examDate,
    interviewDate: row.interviewDate,
    preferredLanguage: row.preferredLanguage,
    strictness: row.strictness,
  };
  await enqueueDashboard(context, event);
}

type LearnerProfile = { examDate?: string; interviewDate?: string; preferredLanguage?: string; strictness?: string };

function readProfile(context: vscode.ExtensionContext): LearnerProfile {
  const raw = context.globalState.get<unknown>(PROFILE_KEY);
  return raw && typeof raw === "object" ? raw as LearnerProfile : {};
}

function settingsSnapshot(context: vscode.ExtensionContext, updatedAt = Date.now()): SettingsEvent {
  const config = vscode.workspace.getConfiguration("comprehensionGuard");
  const profile = readProfile(context);
  return {
    schemaVersion: 1,
    type: "settings.updated",
    eventId: "settings",
    installationId: installationId(context),
    occurredAt: updatedAt,
    updatedAt,
    enabled: config.get<boolean>("enabled", true) ?? true,
    charThreshold: config.get<number>("charThreshold", 200) ?? 200,
    minAnswerLength: config.get<number>("minAnswerLength", 15) ?? 15,
    provider: config.get<string>("provider", "openai") ?? "openai",
    model: config.get<string>("model", "") ?? "",
    gradingMode: config.get<string>("gradingMode", "free-text") ?? "free-text",
    nonCriticalPassFraction: config.get<number>("nonCriticalPassFraction", 0.5) ?? 0.5,
    maxFollowups: config.get<number>("maxFollowups", 3) ?? 3,
    checkPreset: config.get<string>("checkPreset", "standard") ?? "standard",
    agentPause: config.get<boolean>("agentPause", true) ?? true,
    preferredLanguage: config.get<string>("preferredLanguage", "") ?? "",
    strictness: config.get<string>("strictness", "standard") || "standard",
    examDate: profile.examDate ?? "",
    interviewDate: profile.interviewDate ?? "",
  };
}

/** Push the current VS Code settings and profile dates. No-ops while a desktop bag is being applied. */
export async function recordSettings(context: vscode.ExtensionContext): Promise<void> {
  if (suppressSettingsPush || !enabled() || vscode.env.remoteName) return;
  const event = settingsSnapshot(context);
  if (!isSettingsEvent(event)) return;
  await context.globalState.update(SETTINGS_AT, event.updatedAt);
  await enqueueDashboard(context, event);
}

async function pushLocalSettings(context: vscode.ExtensionContext): Promise<void> {
  if (suppressSettingsPush || !enabled() || vscode.env.remoteName) return;
  const profile = readProfile(context);
  const config = vscode.workspace.getConfiguration("comprehensionGuard");
  const { saveProfile } = await import("../memory/remember.js");
  if (suppressSettingsPush) return;
  await saveProfile(context, {
    examDate: profile.examDate ?? "",
    interviewDate: profile.interviewDate ?? "",
    preferredLanguage: config.get<string>("preferredLanguage", "") ?? "",
    strictness: config.get<string>("strictness", "standard") || "standard",
  });
}

async function applyRemoteSettings(context: vscode.ExtensionContext, event: SettingsEvent): Promise<void> {
  suppressSettingsPush = true;
  try {
    const config = vscode.workspace.getConfiguration("comprehensionGuard");
    const target = vscode.ConfigurationTarget.Global;
    const fields: [string, string | number | boolean][] = [
      ["enabled", event.enabled],
      ["charThreshold", event.charThreshold],
      ["minAnswerLength", event.minAnswerLength],
      ["provider", event.provider],
      ["model", event.model],
      ["gradingMode", event.gradingMode],
      ["nonCriticalPassFraction", event.nonCriticalPassFraction],
      ["maxFollowups", event.maxFollowups],
      ["checkPreset", event.checkPreset],
      ["agentPause", event.agentPause !== false],
      ["preferredLanguage", event.preferredLanguage],
      ["strictness", event.strictness],
    ];
    for (const [key, value] of fields) await config.update(key, value, target);
    const { saveProfile } = await import("../memory/remember.js");
    await saveProfile(context, {
      examDate: event.examDate,
      interviewDate: event.interviewDate,
      preferredLanguage: event.preferredLanguage,
      strictness: event.strictness,
    }, false);
    await context.globalState.update(SETTINGS_AT, event.updatedAt);
  } finally {
    suppressSettingsPush = false;
  }
}

async function pullSetup(context: vscode.ExtensionContext): Promise<void> {
  try {
    const link = await connection(context);
    if (!link) return;
    const response = await fetch(localEndpoint(link.endpoint) + "/v1/setup", {
      headers: { Authorization: "Bearer " + link.token },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return;
    const body = await response.json() as { setup?: Record<string, unknown> | null };
    const setup = body.setup;
    if (setup && typeof setup.updatedAt === "number") {
      const applied = context.globalState.get<number>(SETUP_AT) ?? 0;
      if (setup.updatedAt > applied) {
        const remote: SettingsEvent = {
          schemaVersion: 1,
          type: "settings.updated",
          eventId: "settings",
          installationId: "setup",
          occurredAt: setup.updatedAt,
          updatedAt: setup.updatedAt,
          enabled: setup.enabled === true,
          charThreshold: Number(setup.charThreshold) || 200,
          minAnswerLength: Number(setup.minAnswerLength) || 15,
          provider: String(setup.provider ?? "openai"),
          model: String(setup.model ?? ""),
          gradingMode: String(setup.gradingMode ?? "free-text"),
          nonCriticalPassFraction: Number(setup.nonCriticalPassFraction) || 0.5,
          maxFollowups: Number(setup.maxFollowups) || 3,
          checkPreset: String(setup.checkPreset ?? "standard"),
          agentPause: setup.agentPause !== false,
          preferredLanguage: String(setup.preferredLanguage ?? ""),
          strictness: String(setup.strictness ?? "standard"),
          examDate: String(setup.examDate ?? ""),
          interviewDate: String(setup.interviewDate ?? ""),
        };
        if (isSettingsEvent(remote)) await applyRemoteSettings(context, remote);
        if (setup.installHooks === true) {
          await vscode.commands.executeCommand("comprehensionGuard.installAgentHooks");
        }
        await context.globalState.update(SETUP_AT, setup.updatedAt);
      }
    }
    const secrets = await fetch(localEndpoint(link.endpoint) + "/v1/setup/secrets", {
      headers: { Authorization: "Bearer " + link.token },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!secrets.ok) return;
    const payload = await secrets.json() as { keys?: Record<string, unknown> };
    const { setApiKey } = await import("../secrets.js");
    for (const provider of ["openai", "anthropic", "gemini"] as const) {
      const key = payload.keys?.[provider];
      if (typeof key === "string" && key.trim()) await setApiKey(context, provider, key.trim());
    }
  } catch {
    // The next flush tries again.
  }
}

export async function pushProviderKey(context: vscode.ExtensionContext, provider: string, key: string): Promise<void> {
  try {
    const link = await connection(context);
    if (!link) return;
    await fetch(localEndpoint(link.endpoint) + "/v1/setup/key", {
      method: "POST",
      headers: { Authorization: "Bearer " + link.token, "Content-Type": "application/json" },
      body: JSON.stringify({ provider, key }),
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // The key is already in Secret Storage. The next setup save can retry.
  }
}

export async function dashboardSetupFinished(): Promise<boolean> {
  try {
    const raw = await fs.readFile(path.join(desktopDataDir(), "setup.json"), "utf8");
    const setup = JSON.parse(raw) as { completed?: unknown; skipped?: unknown };
    return setup.completed === true || setup.skipped === true;
  } catch {
    return false;
  }
}

async function pullSettings(context: vscode.ExtensionContext): Promise<void> {
  try {
    const link = await connection(context);
    if (!link) return;
    const response = await fetch(localEndpoint(link.endpoint) + "/v1/settings", {
      headers: { Authorization: "Bearer " + link.token },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return;
    const body = await response.json() as { settings?: unknown };
    if (body.settings == null || !isSettingsEvent(body.settings)) return;
    const applied = context.globalState.get<number>(SETTINGS_AT) ?? 0;
    if (body.settings.updatedAt <= applied) return;
    await applyRemoteSettings(context, body.settings);
  } catch {
    // Keep the local values. The next flush tries again.
  }
}

export async function recordPrepSet(
  context: vscode.ExtensionContext,
  kind: "interview" | "exam",
  project: string,
  questions: PrepQuestion[],
): Promise<void> {
  if (!enabled() || vscode.env.remoteName) return;
  const safe = questions
    .map((item) => ({ ...item, path: projectOf(item.path).relative ?? "" }))
    .filter((item) => isRelativePath(item.path));
  if (safe.length === 0) return;
  const event: PrepSetEvent = {
    schemaVersion: 1,
    type: "prepset.created",
    eventId: randomUUID(),
    installationId: installationId(context),
    occurredAt: Date.now(),
    kind,
    project,
    questions: safe,
  };
  await enqueueDashboard(context, event);
}

export function registerDashboardSync(context: vscode.ExtensionContext): void {
  const retry = () => {
    if (!enabled()) return;
    void flush(context).catch(() => {});
    void syncCommits(context).catch(() => {});
  };
  let announced = false;
  const pair = () => {
    if (!enabled()) return;
    void tryAutoPairDesktop(context).then((result) => {
      if (result === "connected" && !announced) {
        announced = true;
        void vscode.window.showInformationMessage("DrawBridge desktop is connected. New checks show up in History and Growth.");
      }
    }).catch(() => {});
  };
  pair();
  void syncCommits(context).catch(() => {});
  const timer = setInterval(() => { retry(); pair(); }, 15000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  context.subscriptions.push(vscode.window.onDidChangeWindowState((state) => {
    if (state.focused) retry();
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
    if (suppressSettingsPush) return;
    const changed = e.affectsConfiguration("comprehensionGuard");
    const syncToggle = e.affectsConfiguration("comprehensionGuard.desktopSyncEnabled");
    if (!changed && !syncToggle) return;
    void (async () => {
      if (changed) await pushLocalSettings(context);
      if (syncToggle) retry();
    })();
  }));
  context.subscriptions.push(vscode.commands.registerCommand("comprehensionGuard.connectDesktop", async () => {
    if (vscode.env.remoteName) { void vscode.window.showWarningMessage("Desktop sync currently supports local VS Code windows only."); return; }
    const paired = await tryAutoPairDesktop(context);
    if (paired === "connected" || paired === "already") {
      void vscode.window.showInformationMessage("DrawBridge desktop is connected. New checks show up in History and Growth.");
      return;
    }
    if (paired === "waiting") {
      void vscode.window.showInformationMessage("DrawBridge found the desktop app, but it is not running. Start it, and this window will connect on its own.");
      return;
    }
    const selected = await vscode.window.showOpenDialog({ canSelectMany: false, title: "Select the desktop backend's pairing-token file" });
    if (!selected?.[0]) return;
    const endpoint = await vscode.window.showInputBox({ prompt: "Desktop backend address", value: "http://127.0.0.1:43821" });
    if (!endpoint) return;
    try {
      const token = (await fs.readFile(selected[0].fsPath, "utf8")).trim();
      if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Select the pairing-token file created by the desktop backend.");
      const address = localEndpoint(endpoint);
      await context.secrets.store(SECRET, token);
      await context.globalState.update(ENDPOINT, address);
      await vscode.workspace.getConfiguration("comprehensionGuard").update("desktopSyncEnabled", true, vscode.ConfigurationTarget.Global);
      await flush(context);
      const box = outbox(context);
      void vscode.window.showInformationMessage(box.connected ? "Desktop dashboard connected." : "Pairing saved. Start the backend; pending checks will retry automatically.");
    } catch (e) { void vscode.window.showErrorMessage("Desktop connection: " + (e instanceof Error ? e.message : "failed")); }
  }));
  const reportSync = async () => {
    const box = outbox(context);
    if (enabled()) await flush(context);
    const last = context.globalState.get<number>(LAST_SYNC);
    const quarantined = await box.quarantined();
    const rejected = quarantined.length ? ` Quarantined (${quarantined.length}) in ${path.join(box.directory, "quarantine")}: ${quarantined.slice(0, 5).map(q => q.file + " (" + q.reason + ")").join("; ")}${quarantined.length > 5 ? "; more files in that folder" : ""}.` : "";
    void vscode.window.showInformationMessage(`Desktop sync: ${enabled() ? box.connected ? "connected" : "waiting for desktop" : "off"}. Pending: ${(await box.pending()).length}. Last synced: ${last ? new Date(last).toLocaleString() : "never"}.${box.lastError ? " " + box.lastError : ""}${rejected}`);
  };
  context.subscriptions.push(vscode.commands.registerCommand("comprehensionGuard.desktopStatus", reportSync));
  context.subscriptions.push(vscode.commands.registerCommand("comprehensionGuard.syncNow", reportSync));
  retry();
}

export const newDashboardCheckId = () => randomUUID();
