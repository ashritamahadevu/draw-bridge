import type { CommitCoverage, CommitEvent, ReviewEvent } from "../../../src/dashboard/protocol.js";
import type { HomeSummary, ProjectSummary } from "../../../src/dashboard/views.js";
import type { RankStage, RankStats } from "../../../src/dashboard/rank.js";
import type { SettingsEvent } from "../../../src/dashboard/protocol.js";
import type { UnderstandStatus } from "../../../src/memory/understanding.js";

export type { HomeSummary, ProjectSummary };
export type RankReport = { stage: RankStage; stats: RankStats; frozen: boolean };
export type ReviewLink = { cardId: string; editor?: string };
export type DueCard = ReviewLink & { concept: string; topic?: string; dueAt: number; filePath?: string; project?: { id: string; name: string } };
export type GrowthPage = {
  days: 7 | 30 | null;
  totalChecks: number;
  completedChecks: number;
  bypassedChecks: number;
  averageScoreOutOfFive: number | null;
  firstTry: { completedChecks: number; averageScoreOutOfFive: number | null };
  points: { eventId: string; timestamp: number; scoreOutOfFive: number }[];
};
export type MapFile = { path: string; status: UnderstandStatus; score: number; core: boolean; concept?: string; topic?: string; projectId?: string; projectName?: string; review?: ReviewLink };
export type MapEdge = { fromPath: string; toPath: string; kind: string; projectId?: string };
export type MapPage = { files: MapFile[]; edges: MapEdge[]; projectId: string | null };

export type HistoryPage = { checks: ReviewEvent[]; limit: number; offset: number; projectId: string | null };
export type CommitRow = CommitEvent & { coverage: CommitCoverage; uncovered: string[] };
export type CommitsPage = { commits: CommitRow[]; projectId: string | null };
export type ProjectsPage = { projects: ProjectSummary[] };
export type ConnectionStatus = {
  schemaVersion: 1; extensionConnected: boolean;
  lastSeenAt: number | null; lastSyncedAt: number | null;
  /** Changes whenever the backend saves something. Absent from a backend older than this field. */
  revision?: number;
};
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };
export type Pagination = { limit: number; offset: number };
export type HistoryQuery = Pagination & { projectId?: string };
export type UpdatePhase = "downloading" | "ready" | "error";
export type UpdateStatus = {
  phase: UpdatePhase;
  version: string | null;
  message: string | null;
};
export type InterviewRole = string;
export type InterviewFeedback = {
  accuracy: string; depth: string; tradeoffs: string; clarity: string;
  summary: string; better: string; score: number;
};
export type InterviewKind = "grill" | "design" | "behavioral";
export type InterviewView = {
  id: string; projectId: string; projectName: string; company: string; role: string; focus: string;
  kind?: InterviewKind;
  checklist?: { id: string; met: boolean }[];
  minutes: 10 | 20 | 30; concepts: string[]; startedAt: number; endsAt: number;
  status: "active" | "complete"; index: number; total: number; modelNote: string | null;
  pending: { title: string; question: string; followUp: boolean; topic: string; concept: string } | null;
  stages: { title: string; concepts: string[]; topic: string; turns: { question: string; answer: string }[]; feedback: InterviewFeedback | null }[];
};
export type InterviewSummary = {
  id: string; projectId: string; projectName: string; concepts: string[];
  startedAt: number; status: "active" | "complete"; minutes: number; score: number | null;
};
export type InterviewPrep = {
  projectId: string; projectName: string; interviewDate: string;
  files: { path: string; core: boolean; aiWritten: boolean; concepts: string[]; topic: string }[];
  focus: { concept: string; detail: string }[];
};
export type LicenseStatus = { email: string; features: string[]; entitled: boolean; upgradeUrl: string };
export type SetupRecord = {
  updatedAt: number; completed: boolean; skipped: boolean; installHooks: boolean;
  enabled: boolean; charThreshold: number; minAnswerLength: number; provider: string; model: string;
  gradingMode: string; nonCriticalPassFraction: number; maxFollowups: number; checkPreset: string;
  preferredLanguage: string; strictness: string; examDate: string; interviewDate: string;
};
export type SetupStatus = {
  setup: SetupRecord | null;
  keys: { openai: boolean; anthropic: boolean; gemini: boolean };
  hooksInstalled: boolean;
  extensionConnected: boolean;
};
export type CliProbe = { installed: boolean; signedIn: boolean; detail: string; loginCommand: string | null };

export interface DashboardBridge {
  readHome(): Promise<Result<HomeSummary>>;
  readHistory(query: HistoryQuery): Promise<Result<HistoryPage>>;
  readCommits(projectId?: string): Promise<Result<CommitsPage>>;
  readProjects(): Promise<Result<ProjectsPage>>;
  readStatus(): Promise<Result<ConnectionStatus>>;
  readRank(): Promise<Result<RankReport>>;
  readDue(): Promise<Result<{ cards: DueCard[] }>>;
  readGrowth(days: "7" | "30" | "all"): Promise<Result<GrowthPage>>;
  readMap(projectId?: string): Promise<Result<MapPage>>;
  readInterviewPrep(projectId: string): Promise<Result<{ prep: InterviewPrep }>>;
  readInterviews(): Promise<Result<{ interviews: InterviewSummary[] }>>;
  readInterview(id: string): Promise<Result<{ interview: InterviewView }>>;
  startInterview(body: { projectId: string; company: string; role: string; focus: string; minutes: 10 | 20 | 30; kind?: InterviewKind }): Promise<Result<{ interview: InterviewView }>>;
  answerInterview(id: string, answer: string): Promise<Result<{ interview: InterviewView }>>;
  readSettings(): Promise<Result<{ settings: SettingsEvent | null }>>;
  writeSettings(event: unknown): Promise<Result<{ eventId: string }>>;
  readSetup(): Promise<Result<SetupStatus>>;
  writeSetup(record: unknown): Promise<Result<{ setup: SetupRecord; hooksInstalled: boolean; hookDetail: string }>>;
  writeSetupKey(body: { provider: string; key: string }): Promise<Result<{ keys: SetupStatus["keys"] }>>;
  probeCli(provider: string): Promise<Result<CliProbe>>;
  probeOllama(): Promise<Result<{ ready: boolean; detail: string }>>;
  installHooks(): Promise<Result<{ hooksInstalled: boolean; detail: string }>>;
  openCliLogin(provider: string): Promise<Result<null>>;
  readLicense(): Promise<Result<LicenseStatus>>;
  refreshLicense(): Promise<Result<LicenseStatus>>;
  licenseSignIn(email: string): Promise<Result<{ ok: true }>>;
  licenseActivate(body: { email?: string; code?: string; sessionId?: string }): Promise<Result<LicenseStatus>>;
  licenseCheckout(email: string): Promise<Result<{ url: string }>>;
  licensePortal(email: string): Promise<Result<{ url: string }>>;
  openExternal(url: string): Promise<Result<null>>;
  loadScenario?(name: string): Promise<Result<{ scenario: string | null }>>;
  readScenario?(): Promise<Result<{ scenario: string | null }>>;
  openRecall(review: ReviewLink): Promise<Result<null>>;
  readUpdateStatus(): Promise<UpdateStatus | null>;
  onUpdateStatus(listener: (status: UpdateStatus) => void): () => void;
  installUpdate(): Promise<Result<null>>;
}
