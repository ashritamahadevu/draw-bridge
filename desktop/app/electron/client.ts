import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isCommitEvent, isRelativePath, isReviewEvent, isSettingsEvent } from "../../../src/dashboard/protocol.js";
import { isProjectId, isProjectSummary } from "../../../src/dashboard/views.js";
import type { CliProbe, CommitsPage, ConnectionStatus, DueCard, GrowthPage, HistoryPage, HistoryQuery, HomeSummary, InterviewPrep, InterviewSummary, InterviewView, LicenseStatus, MapPage, ProjectsPage, RankReport, Result, SetupRecord, SetupStatus } from "./contract.js";
import type { SettingsEvent } from "../../../src/dashboard/protocol.js";

export function validPagination(value: unknown): value is HistoryQuery {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { limit, offset, projectId } = value as HistoryQuery;
  return Number.isInteger(limit) && limit >= 1 && limit <= 200 &&
    Number.isSafeInteger(offset) && offset >= 0 &&
    (projectId === undefined || isProjectId(projectId));
}

const timestamp = (v: unknown) => v === null || (Number.isSafeInteger(v) && (v as number) >= 0);

function isLicenseStatus(value: unknown): value is LicenseStatus {
  const page = value as LicenseStatus | null;
  return !!page && typeof page.email === "string" && Array.isArray(page.features)
    && page.features.every((feature) => typeof feature === "string")
    && typeof page.entitled === "boolean" && typeof page.upgradeUrl === "string";
}

function isInterviewView(value: unknown, id?: string): value is { interview: InterviewView } {
  const interview = (value as { interview?: InterviewView } | null)?.interview;
  if (!interview || typeof interview.id !== "string" || (id !== undefined && interview.id !== id)) return false;
  if (!Array.isArray(interview.stages) || !Array.isArray(interview.concepts)) return false;
  if (interview.pending !== null && (typeof interview.pending?.question !== "string" || typeof interview.pending.title !== "string" || typeof interview.pending.topic !== "string")) return false;
  return interview.stages.every((stage) => typeof stage?.title === "string" && Array.isArray(stage.turns) &&
    (stage.feedback === null || typeof stage.feedback?.summary === "string"));
}

/** Talks to the standalone backend. That process remains the sole SQLite and token owner. */
export class DashboardClient {
  constructor(private readonly settings: { directory: string; port: number; demoScenarios?: boolean }) {}

  static fromEnvironment(options?: { demoScenarios?: boolean }) {
    return new DashboardClient({
      directory: path.resolve(process.env.DRAWBRIDGE_DATA_DIR ?? path.join(os.homedir(), ".drawbridge")),
      port: Number(process.env.DRAWBRIDGE_PORT ?? 43821),
      demoScenarios: options?.demoScenarios === true,
    });
  }

  private async port(): Promise<number> {
    if (process.env.DRAWBRIDGE_PORT) return Number(process.env.DRAWBRIDGE_PORT);
    try {
      const raw = (await fs.readFile(path.join(this.settings.directory, "backend-port"), "utf8")).trim();
      const port = Number(raw);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    } catch {
      // The backend has not published a port yet.
    }
    return this.settings.port;
  }

  private async request<T>(route: string, validate: (v: unknown) => v is T, body?: unknown, timeoutMs = 5000): Promise<Result<T>> {
    if (!Number.isInteger(this.settings.port) || this.settings.port < 1 || this.settings.port > 65535) {
      return { ok: false, error: "Invalid DRAWBRIDGE_PORT. Use the same port as the standalone backend, then restart the desktop app." };
    }
    let token: string;
    try { token = (await fs.readFile(path.join(this.settings.directory, "pairing-token"), "utf8")).trim(); }
    catch { return { ok: false, error: "Pairing configuration unavailable. Quit DrawBridge and open it again. If you set DRAWBRIDGE_DATA_DIR, use that same folder for the backend." }; }
    if (!/^[a-f0-9]{64}$/.test(token)) {
      return { ok: false, error: "The existing pairing-token file is invalid. Check the backend configuration; the desktop app will not replace this file." };
    }
    try {
      const response = await fetch(`http://127.0.0.1:${await this.port()}${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(this.settings.demoScenarios ? { "X-Drawbridge-Demo": "1" } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 402) {
        return { ok: false, error: "This needs a DrawBridge subscription. Open Settings to upgrade." };
      }
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: "Pairing was rejected. Check that both terminals use the same DRAWBRIDGE_DATA_DIR and DRAWBRIDGE_PORT. The existing token has not been changed." };
      }
      if (response.status === 404 && (route === "/v1/projects" || route === "/v1/home")) {
        return { ok: false, error: "This backend does not support " + (route === "/v1/home" ? "Home summaries" : "project summaries") + " yet. Quit DrawBridge and open it again, then Refresh." };
      }
      if (!response.ok) return { ok: false, error: `The local backend returned HTTP ${response.status}. Check its terminal, then Refresh.` };
      const value: unknown = await response.json();
      if (!validate(value)) return { ok: false, error: "The backend response is incompatible with this desktop version. Rebuild and restart the backend and desktop app from the same checkout." };
      return { ok: true, data: value };
    } catch {
      // Never return raw exceptions, response bodies or authorization headers to React.
      return { ok: false, error: "Local backend unavailable or timed out. Quit DrawBridge and open it again, then Refresh." };
    }
  }

  readHistory(value: unknown): Promise<Result<HistoryPage>> {
    if (!validPagination(value)) return Promise.resolve({ ok: false, error: "Invalid history pagination." });
    const { limit, offset, projectId } = value;
    const filter = projectId === undefined ? "" : "&projectId=" + encodeURIComponent(projectId);
    return this.request(`/v1/history?limit=${limit}&offset=${offset}${filter}`, (v): v is HistoryPage => {
      const p = v as HistoryPage | null;
      return !!p && p.limit === limit && p.offset === offset && p.projectId === (projectId ?? null) && Array.isArray(p.checks) &&
        p.checks.length <= limit && p.checks.every(e => isReviewEvent(e) && (projectId === undefined || e.project.id === projectId));
    });
  }

  readCommits(projectId?: string): Promise<Result<CommitsPage>> {
    if (projectId !== undefined && !isProjectId(projectId)) return Promise.resolve({ ok: false, error: "Invalid project ID." });
    const filter = projectId === undefined ? "" : "?projectId=" + encodeURIComponent(projectId);
    return this.request("/v1/commits" + filter, (v): v is CommitsPage => {
      const page = v as CommitsPage | null;
      return !!page && page.projectId === (projectId ?? null) && Array.isArray(page.commits) && page.commits.every((commit) =>
        isCommitEvent(commit)
        && (commit.coverage === "covered" || commit.coverage === "partial" || commit.coverage === "unchecked")
        && Array.isArray(commit.uncovered) && commit.uncovered.every((file) => typeof file === "string" && isRelativePath(file)));
    });
  }

  readProjects(): Promise<Result<ProjectsPage>> {
    return this.request("/v1/projects", (v): v is ProjectsPage => {
      const p = v as ProjectsPage | null;
      return !!p && Array.isArray(p.projects) && p.projects.every(isProjectSummary) &&
        new Set(p.projects.map(project => project.id)).size === p.projects.length;
    });
  }

  readHome(): Promise<Result<HomeSummary>> {
    return this.request("/v1/home", (v): v is HomeSummary => {
      const h = v as HomeSummary | null;
      return !!h && Array.isArray(h.recentChecks) && h.recentChecks.length <= 3 &&
        h.recentChecks.every(isReviewEvent) &&
        Array.isArray(h.weakPoints) && h.weakPoints.length <= 3 &&
        h.weakPoints.every(w => !!w && typeof w.concept === "string" && w.concept.trim().length > 0 &&
          w.concept.length <= 200 && Number.isFinite(w.averageScore) && w.averageScore >= 0 && w.averageScore <= 1 &&
          Number.isSafeInteger(w.scoredChecks) && w.scoredChecks > 0 &&
          (w.filePath === null || (typeof w.filePath === "string" && isRelativePath(w.filePath))) &&
          !!w.project && isProjectId(w.project.id) && typeof w.project.name === "string" && w.project.name.length <= 500) &&
        new Set(h.weakPoints.map(w => w.concept)).size === h.weakPoints.length &&
        new Set(h.recentChecks.map(e => e.eventId)).size === h.recentChecks.length;
    });
  }

  readStatus(): Promise<Result<ConnectionStatus>> {
    return this.request("/v1/status", (v): v is ConnectionStatus => {
      const s = v as ConnectionStatus | null;
      return !!s && s.schemaVersion === 1 && typeof s.extensionConnected === "boolean" &&
        timestamp(s.lastSeenAt) && timestamp(s.lastSyncedAt) &&
        (s.revision === undefined || Number.isSafeInteger(s.revision));
    });
  }

  readRank(): Promise<Result<RankReport>> {
    const stat = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
    return this.request("/v1/rank", (v): v is RankReport => {
      const rank = v as RankReport | null;
      return !!rank && ["peasant", "squire", "knight", "wizard", "king"].includes(rank.stage) &&
        typeof rank.frozen === "boolean" && !!rank.stats &&
        stat(rank.stats.iq) && stat(rank.stats.range) && stat(rank.stats.recall) &&
        stat(rank.stats.grit) && stat(rank.stats.streak) && stat(rank.stats.total) &&
        Number.isSafeInteger(rank.stats.followups) && rank.stats.followups >= 0;
    });
  }

  readDue(): Promise<Result<{ cards: DueCard[] }>> {
    return this.request("/v1/recall?due=now", (v): v is { cards: DueCard[] } => {
      const page = v as { cards?: DueCard[] } | null;
      return !!page && Array.isArray(page.cards) && page.cards.every((card) =>
        !!card && typeof card.concept === "string" && timestamp(card.dueAt) &&
        typeof card.cardId === "string" &&
        (card.topic === undefined || typeof card.topic === "string") &&
        (card.filePath === undefined || typeof card.filePath === "string") &&
        (card.editor === undefined || typeof card.editor === "string") &&
        (card.project === undefined || (!!card.project && typeof card.project.id === "string")));
    });
  }

  readGrowth(days: "7" | "30" | "all"): Promise<Result<GrowthPage>> {
    return this.request("/v1/growth?days=" + days, (v): v is GrowthPage => {
      const page = v as GrowthPage | null;
      return !!page && (page.days === 7 || page.days === 30 || page.days === null) &&
        Number.isSafeInteger(page.totalChecks) && Number.isSafeInteger(page.completedChecks) &&
        Array.isArray(page.points);
    });
  }

  readMap(projectId?: string): Promise<Result<MapPage>> {
    if (projectId !== undefined && !isProjectId(projectId)) return Promise.resolve({ ok: false, error: "Invalid project ID." });
    const filter = projectId === undefined ? "" : "?projectId=" + encodeURIComponent(projectId);
    return this.request("/v1/map" + filter, (v): v is MapPage => {
      const page = v as MapPage | null;
      return !!page && page.projectId === (projectId ?? null) && Array.isArray(page.files) && Array.isArray(page.edges) &&
        page.files.every((file) => typeof file.path === "string" && typeof file.score === "number" &&
          ["understood", "in-progress", "not-yet", "skipped"].includes(file.status) &&
          (file.concept === undefined || typeof file.concept === "string") &&
          (file.topic === undefined || typeof file.topic === "string") &&
          (file.projectId === undefined || typeof file.projectId === "string") &&
          (file.review === undefined || (!!file.review && typeof file.review.cardId === "string")) &&
          (projectId === undefined || file.projectId === projectId)) &&
        page.edges.every((edge) => typeof edge.fromPath === "string" && typeof edge.toPath === "string");
    });
  }

  readSettings(): Promise<Result<{ settings: SettingsEvent | null }>> {
    return this.request("/v1/settings", (v): v is { settings: SettingsEvent | null } => {
      const page = v as { settings?: unknown } | null;
      return !!page && (page.settings === null || isSettingsEvent(page.settings));
    });
  }

  readScenario(): Promise<Result<{ scenario: string | null }>> {
    return this.request("/v1/demo/scenario", (v): v is { scenario: string | null } => {
      const page = v as { scenario?: unknown } | null;
      return !!page && (page.scenario === null || typeof page.scenario === "string");
    });
  }

  loadScenario(name: string): Promise<Result<{ scenario: string | null }>> {
    return this.request("/v1/demo/scenario", (v): v is { scenario: string | null } => {
      const page = v as { scenario?: unknown } | null;
      return !!page && page.scenario === (name || null);
    }, { name: name || null });
  }

  readInterviewPrep(projectId: string): Promise<Result<{ prep: InterviewPrep }>> {
    if (!isProjectId(projectId)) return Promise.resolve({ ok: false, error: "That project cannot be opened." });
    return this.request("/v1/interview/prep?projectId=" + encodeURIComponent(projectId), (v): v is { prep: InterviewPrep } => {
      const page = v as { prep?: InterviewPrep } | null;
      return !!page?.prep && page.prep.projectId === projectId && Array.isArray(page.prep.files) && Array.isArray(page.prep.focus);
    });
  }

  readInterviews(): Promise<Result<{ interviews: InterviewSummary[] }>> {
    return this.request("/v1/interviews", (v): v is { interviews: InterviewSummary[] } => {
      const page = v as { interviews?: InterviewSummary[] } | null;
      return !!page && Array.isArray(page.interviews) && page.interviews.every((item) =>
        typeof item?.id === "string" && typeof item.projectName === "string" && Array.isArray(item.concepts) &&
        (item.status === "active" || item.status === "complete"));
    });
  }

  readInterview(id: string): Promise<Result<{ interview: InterviewView }>> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return Promise.resolve({ ok: false, error: "That interview cannot be opened." });
    return this.request("/v1/interviews/" + id, (v): v is { interview: InterviewView } => isInterviewView(v, id));
  }

  startInterview(body: { projectId: string; company: string; role: string; focus: string; minutes: 10 | 20 | 30; kind?: "grill" | "design" | "behavioral" }): Promise<Result<{ interview: InterviewView }>> {
    return this.request("/v1/interviews", (v): v is { interview: InterviewView } => isInterviewView(v), body, 120000);
  }

  answerInterview(id: string, answer: string): Promise<Result<{ interview: InterviewView }>> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return Promise.resolve({ ok: false, error: "That interview cannot be opened." });
    return this.request("/v1/interviews/" + id + "/answer", (v): v is { interview: InterviewView } => isInterviewView(v, id), { answer }, 120000);
  }

  readLicense(): Promise<Result<LicenseStatus>> {
    return this.request("/v1/license", isLicenseStatus, undefined, 20000);
  }

  refreshLicense(): Promise<Result<LicenseStatus>> {
    return this.request("/v1/license/refresh", isLicenseStatus, {}, 20000);
  }

  licenseSignIn(email: string): Promise<Result<{ ok: true }>> {
    return this.request("/v1/license/signin", (v): v is { ok: true } => (v as { ok?: unknown } | null)?.ok === true, { email }, 20000);
  }

  licenseActivate(body: { email?: string; code?: string; sessionId?: string }): Promise<Result<LicenseStatus>> {
    return this.request("/v1/license/activate", isLicenseStatus, body, 20000);
  }

  licenseCheckout(email: string): Promise<Result<{ url: string }>> {
    return this.request("/v1/license/checkout", (v): v is { url: string } => typeof (v as { url?: unknown } | null)?.url === "string", { email }, 20000);
  }

  licensePortal(email: string): Promise<Result<{ url: string }>> {
    return this.request("/v1/license/portal", (v): v is { url: string } => typeof (v as { url?: unknown } | null)?.url === "string", { email }, 20000);
  }

  readSetup(): Promise<Result<SetupStatus>> {
    return this.request("/v1/setup", (v): v is SetupStatus => {
      const page = v as SetupStatus | null;
      return !!page && (page.setup === null || typeof page.setup?.provider === "string")
        && typeof page.keys?.openai === "boolean" && typeof page.hooksInstalled === "boolean";
    });
  }

  writeSetup(record: unknown): Promise<Result<{ setup: SetupRecord; hooksInstalled: boolean; hookDetail: string }>> {
    return this.request("/v1/setup", (v): v is { setup: SetupRecord; hooksInstalled: boolean; hookDetail: string } => {
      const page = v as { setup?: SetupRecord; hooksInstalled?: unknown; hookDetail?: unknown } | null;
      return !!page?.setup && typeof page.setup.provider === "string" && typeof page.hooksInstalled === "boolean" && typeof page.hookDetail === "string";
    }, record, 20000);
  }

  writeSetupKey(body: unknown): Promise<Result<{ keys: SetupStatus["keys"] }>> {
    const value = body as { provider?: unknown; key?: unknown };
    if (typeof value?.provider !== "string" || typeof value.key !== "string") {
      return Promise.resolve({ ok: false, error: "Enter an API key." });
    }
    return this.request("/v1/setup/key", (v): v is { keys: SetupStatus["keys"] } => {
      const page = v as { keys?: SetupStatus["keys"] } | null;
      return !!page?.keys && typeof page.keys.openai === "boolean";
    }, { provider: value.provider, key: value.key });
  }

  probeCli(provider: string): Promise<Result<CliProbe>> {
    return this.request("/v1/setup/cli", (v): v is CliProbe => {
      const page = v as CliProbe | null;
      return !!page && typeof page.installed === "boolean" && typeof page.signedIn === "boolean" && typeof page.detail === "string";
    }, { provider }, 15000);
  }

  probeOllama(): Promise<Result<{ ready: boolean; detail: string }>> {
    return this.request("/v1/setup/ollama", (v): v is { ready: boolean; detail: string } => {
      const page = v as { ready?: unknown; detail?: unknown } | null;
      return !!page && typeof page.ready === "boolean" && typeof page.detail === "string";
    });
  }

  installHooks(): Promise<Result<{ hooksInstalled: boolean; detail: string }>> {
    return this.request("/v1/setup/hooks", (v): v is { hooksInstalled: boolean; detail: string } => {
      const page = v as { hooksInstalled?: unknown; detail?: unknown } | null;
      return !!page && typeof page.hooksInstalled === "boolean" && typeof page.detail === "string";
    }, {}, 20000);
  }

  writeSettings(event: unknown): Promise<Result<{ eventId: string }>> {
    if (!isSettingsEvent(event)) return Promise.resolve({ ok: false, error: "Those settings are not valid." });
    return this.request("/v1/events", (v): v is { eventId: string } => {
      const ack = v as { eventId?: unknown } | null;
      return !!ack && ack.eventId === event.eventId;
    }, event);
  }
}
