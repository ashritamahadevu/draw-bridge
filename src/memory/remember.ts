import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { AttemptRecord, ConceptMastery, FileKnowledge, GoalProgress, QuestionGoal, RecallCard, ReviewTarget } from "../types";
import {
  DEFAULT_BKT,
  discountJudgeScore,
  graderErrors,
  masteryAfterCheck,
  nextElo,
} from "./bkt";
import { complexityOf, isCoreFile } from "./projectMap";
import { deservesCard, isTestPath, labelOf, openProject } from "./reviewTarget";
import { advanceCard, newCard, type RecallOutcome } from "./scheduler";
import { recordFile, recordMastery, recordProfile, recordRecallCard, recordReview, recordSettings } from "../dashboard/service";
import { queueCard, queueFileKnowledge, queueMastery, queueProfile, queueReview } from "./sync";

const MASTERY_KEY = "comprehensionGuard.conceptMastery";
const GOAL_KEY = "comprehensionGuard.goalProgress";
const CARD_KEY = "comprehensionGuard.recallCards";
const PROFILE_KEY = "comprehensionGuard.profile";
const FILE_KEY = "comprehensionGuard.fileKnowledge";

export function getMastery(context: vscode.ExtensionContext): ConceptMastery[] {
  const raw = context.globalState.get<ConceptMastery[]>(MASTERY_KEY, []);
  return Array.isArray(raw) ? raw : [];
}

/** Mastery at which an older row, saved before goals were tracked, counts as a passed trace. */
const PROVEN_BEFORE_GOALS = 0.7;

/**
 * Goals tried and passed under each concept. It stays on this computer.
 * Every check before goals existed was a trace, so an older mastery row counts as one.
 */
export function getGoalProgress(context: vscode.ExtensionContext): Record<string, GoalProgress> {
  const saved = context.globalState.get<Record<string, GoalProgress>>(GOAL_KEY, {});
  const progress: Record<string, GoalProgress> = { ...saved };
  for (const row of getMastery(context)) {
    if (!progress[row.concept] && row.attempts > 0) {
      progress[row.concept] = {
        trace: { attempts: row.attempts, passes: row.mastery >= PROVEN_BEFORE_GOALS ? 1 : 0, lastSeen: row.lastSeen },
      };
    }
  }
  return progress;
}

function withGoal(progress: GoalProgress, goal: QuestionGoal, passed: boolean, now: number): GoalProgress {
  const prior = progress[goal];
  return {
    ...progress,
    [goal]: {
      attempts: (prior?.attempts ?? 0) + 1,
      passes: (prior?.passes ?? 0) + (passed ? 1 : 0),
      lastSeen: now,
    },
  };
}

export function getCards(context: vscode.ExtensionContext): RecallCard[] {
  const raw = context.globalState.get<RecallCard[]>(CARD_KEY, []);
  return Array.isArray(raw) ? raw : [];
}

export type FunctionCard = RecallCard & { target: ReviewTarget };

/** Due functions in the projects open in this window. Other projects wait until they are opened. */
export function dueCards(context: vscode.ExtensionContext, now = Date.now()): FunctionCard[] {
  return getCards(context)
    .filter((card): card is FunctionCard =>
      card.target !== undefined && !card.retired && card.dueAt <= now && openProject(card.target) !== undefined)
    .sort((a, b) => a.dueAt - b.dueAt);
}

export function findCard(context: vscode.ExtensionContext, cardId: string): FunctionCard | undefined {
  return getCards(context).find((card): card is FunctionCard => card.target?.cardId === cardId);
}

async function saveCard(context: vscode.ExtensionContext, card: RecallCard, replaces?: string): Promise<void> {
  const cardId = card.target?.cardId;
  const rest = getCards(context).filter((item) => {
    const id = item.target?.cardId;
    return id === undefined || (id !== cardId && id !== replaces);
  });
  await context.globalState.update(CARD_KEY, [...rest, card]);
  if (!card.retired) {
    queueCard(context, card);
  }
  await recordRecallCard(context, card);
}

/** Moves one function's schedule. A spaced review calls this once, however many questions it asked. */
export async function scheduleReview(
  context: vscode.ExtensionContext,
  target: ReviewTarget,
  outcome: RecallOutcome,
  score: number,
  now = Date.now(),
  concept = target.concept,
): Promise<void> {
  const existing = findCard(context, target.cardId);
  if (!existing && !deservesCard(target, outcome === "remembered")) {
    return;
  }
  const card = existing ?? newCard(concept, now, labelOf(target));
  await saveCard(context, { ...advanceCard(card, outcome, score, now), topic: labelOf(target), target, retired: undefined });
}

/** Keeps the schedule when a function has moved to another file. */
export async function moveCard(context: vscode.ExtensionContext, card: FunctionCard, target: ReviewTarget): Promise<void> {
  if (card.target.cardId === target.cardId) {
    return;
  }
  await recordRecallCard(context, { ...card, retired: true });
  await saveCard(context, { ...card, topic: labelOf(target), target }, card.target.cardId);
}

/** Stops offering a function that is gone. Its history stays, in case it is on another branch. */
export async function retireCard(context: vscode.ExtensionContext, card: FunctionCard): Promise<void> {
  await saveCard(context, { ...card, retired: true });
}

export function getFileKnowledge(context: vscode.ExtensionContext): FileKnowledge[] {
  const raw = context.globalState.get<FileKnowledge[]>(FILE_KEY, []);
  return Array.isArray(raw) ? raw : [];
}

export async function annotateFile(
  context: vscode.ExtensionContext,
  file: { path: string; concepts: string[]; topic?: string; core?: boolean; complexity?: number; centrality?: number },
): Promise<void> {
  await markFile(context, {
    path: file.path,
    concepts: file.concepts,
    passed: true,
    aiWritten: true,
    topic: file.topic,
    core: file.core,
    complexity: file.complexity,
    centrality: file.centrality,
    updatedAt: Date.now(),
  });
}

export function getProfile(context: vscode.ExtensionContext) {
  return context.globalState.get(PROFILE_KEY, {}) as {
    examDate?: string;
    interviewDate?: string;
    preferredLanguage?: string;
    strictness?: string;
  };
}

export async function saveProfile(
  context: vscode.ExtensionContext,
  profile: { examDate?: string; interviewDate?: string; preferredLanguage?: string; strictness?: string },
  syncDesktop = true,
): Promise<void> {
  await context.globalState.update(PROFILE_KEY, profile);
  queueProfile(context, profile);
  if (!syncDesktop) return;
  await recordProfile(context, profile);
  await recordSettings(context);
}

/**
 * Updates mastery and the function's schedule after a graded check.
 * Bypass and explanation outcomes are not graded and must not call this.
 * A spaced review passes `schedule: false` and calls `scheduleReview` once at the end.
 */
export async function rememberCheck(
  context: vscode.ExtensionContext,
  record: AttemptRecord,
  options: { schedule?: boolean } = {},
): Promise<number | undefined> {
  const tags = record.conceptTags.length > 0 ? record.conceptTags : ["unspecified"];
  let firstMastery: number | undefined;
  const score = record.score ?? (record.passed ? 1 : 0);
  const now = record.timestamp;
  const mastery = getMastery(context);
  // Read before the rows below change, or this check would also count as an older one.
  const progress = getGoalProgress(context);

  for (const concept of tags) {
    const prior = mastery.find((row) => row.concept === concept);
    const next = masteryAfterCheck(prior?.mastery ?? DEFAULT_BKT.prior, score, {
      passed: record.passed,
      multipleChoice: record.mode === "multiple-choice",
    });
    const elo = nextElo(prior?.elo ?? 1000, score);
    const rounded = Math.round(next * 1000) / 1000;
    if (firstMastery === undefined) {
      firstMastery = rounded;
    }
    const row: ConceptMastery = {
      concept,
      mastery: rounded,
      elo,
      attempts: (prior?.attempts ?? 0) + 1,
      lastSeen: now,
    };
    const index = mastery.findIndex((item) => item.concept === concept);
    if (index >= 0) {
      mastery[index] = row;
    } else {
      mastery.push(row);
    }
    queueMastery(context, row);
    await recordMastery(context, row);
  }

  await context.globalState.update(MASTERY_KEY, mastery);
  // The planner looks up the function's own concept, which the model's tags may leave out.
  for (const concept of new Set([...(record.concept ? [record.concept] : []), ...tags])) {
    progress[concept] = withGoal(progress[concept] ?? {}, record.goal ?? "trace", record.passed, now);
  }
  await context.globalState.update(GOAL_KEY, progress);
  if (record.target && options.schedule !== false) {
    await scheduleReview(context, record.target, record.passed ? "remembered" : "forgot", score, now, record.conceptTags[0]);
  }

  if (record.passed && record.filePath) {
    await markFile(context, {
      path: record.filePath.replace(/\\/g, "/"),
      concepts: tags,
      topic: record.topic,
      passed: true,
      aiWritten: record.source === "agent",
      updatedAt: now,
    });
  }
  return firstMastery;
}

/** Reads the file to tell application code from tests, docs, and config. */
async function describeFile(filePath: string): Promise<Pick<FileKnowledge, "core" | "complexity">> {
  const folder = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(filePath));
  const relative = folder ? path.relative(folder.uri.fsPath, filePath).replace(/\\/g, "/") : path.basename(filePath);
  // A check can finish before the agent's new file is written, so the text may not be there yet.
  const text = await fs.promises.readFile(filePath, "utf8").catch(() => undefined);
  return {
    core: !isTestPath(relative) && isCoreFile(relative, text),
    ...(text?.trim() ? { complexity: complexityOf(text) } : {}),
  };
}

/** Files saved before `core` was worked out never got one, which left them off the dashboard's lists. */
export async function describeSavedFiles(context: vscode.ExtensionContext): Promise<void> {
  for (const row of getFileKnowledge(context)) {
    // Another project's file waits until that project is open, because the dashboard needs its folder.
    if (row.core !== undefined || !vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(row.path)) || !fs.existsSync(row.path)) continue;
    await markFile(context, row);
  }
}

async function markFile(context: vscode.ExtensionContext, passed: FileKnowledge): Promise<void> {
  const next = { ...passed, ...(await describeFile(passed.path)) };
  const rows = getFileKnowledge(context);
  const index = rows.findIndex((row) => row.path === next.path);
  if (index >= 0) {
    const prev = rows[index];
    rows[index] = {
      ...prev,
      ...next,
      concepts: Array.from(new Set([...prev.concepts, ...next.concepts])),
      aiWritten: prev.aiWritten || next.aiWritten,
      topic: next.topic ?? prev.topic,
      core: next.core ?? prev.core,
      complexity: next.complexity ?? prev.complexity,
      centrality: next.centrality ?? prev.centrality,
    };
    queueFileKnowledge(context, rows[index]);
    await recordFile(context, rows[index]);
  } else {
    rows.push(next);
    queueFileKnowledge(context, next);
    await recordFile(context, next);
  }
  await context.globalState.update(FILE_KEY, rows);
}

export type ReviewEvent = {
  eventId?: string;
  concepts: string[];
  topic?: string;
  eventKind: "check" | "recall" | "bypass" | "explain";
  source?: string;
  mode?: string;
  goal?: QuestionGoal;
  shape?: "general" | "chunk";
  groupId?: string;
  score?: number;
  passed?: boolean;
  followups: number;
  masteryAfter?: number;
  filePath?: string;
  question?: string;
  studentAnswer?: string;
  misconception?: string;
  feedback?: string;
  outcome?: "pass" | "fail" | "bypass" | "explained" | "disputed" | "ungraded";
  askedForExplanation: boolean;
  explanation?: string;
  judgeConfigId?: string;
};

const REVIEW_KEY = "comprehensionGuard.reviewEvents";

export async function logReview(context: vscode.ExtensionContext, event: ReviewEvent): Promise<void> {
  const prev = context.globalState.get<ReviewEvent[]>(REVIEW_KEY, []);
  const next = [...(Array.isArray(prev) ? prev : []), event].slice(-1000);
  await context.globalState.update(REVIEW_KEY, next);
  queueReview(context, event);
  const outcome = event.outcome ?? (event.eventKind === "bypass"
    ? "bypass"
    : event.eventKind === "explain"
      ? "explained"
      : event.score === undefined && event.passed === undefined
        ? "ungraded"
        : event.passed
          ? "pass"
          : "fail");
  const eventId = event.eventId ?? randomId();
  await recordReview(context, {
    eventId,
    timestamp: Date.now(),
    concepts: event.concepts,
    topic: event.topic,
    question: event.question ?? "",
    answer: event.studentAnswer ?? "",
    feedback: event.feedback ?? (event.askedForExplanation ? "Explanation requested." : outcome === "pass" || outcome === "disputed" ? "Correct." : outcome === "ungraded" ? "Grader could not decide." : outcome === "fail" ? "Not quite." : ""),
    misconception: event.misconception ?? "",
    outcome,
    score: outcome === "bypass" || outcome === "explained" || outcome === "ungraded" ? null : event.score ?? null,
    source: event.source ?? "unknown",
    mode: event.mode ?? "free-text",
    goal: event.goal,
    shape: event.shape,
    groupId: event.groupId,
    filePath: event.filePath,
    retries: event.followups,
    masteryAfter: event.masteryAfter,
  });
}

function randomId(): string {
  return Math.random().toString(16).slice(2) + Date.now().toString(16);
}

export function gradedScore(record: Pick<AttemptRecord, "mode" | "passed" | "criterionResults" | "goal">): number {
  if (record.mode === "multiple-choice") {
    return record.passed ? 1 : 0;
  }
  const results = record.criterionResults ?? [];
  const applicable = results.filter((item) => item.verdict !== "n/a");
  const raw = applicable.length === 0
    ? (record.passed ? 1 : 0)
    : applicable.filter((item) => item.verdict === "pass").length / applicable.length;
  const passed = raw >= 0.5;
  const { falseFail, falsePass } = graderErrors(record.goal);
  const discounted = discountJudgeScore(passed, falseFail, falsePass);
  return raw === 0 || raw === 1 ? discounted : raw * discounted + (1 - raw) * (1 - discounted);
}

export function misconceptionsFor(record: Pick<AttemptRecord, "mode" | "passed" | "criterionResults">): string[] {
  if (record.passed) {
    return [];
  }
  if (record.mode === "multiple-choice") {
    return ["wrong-option"];
  }
  const missed = (record.criterionResults ?? [])
    .filter((item) => item.verdict === "fail")
    .map((item) => "criterion:" + item.id);
  return missed.length > 0 ? missed : ["incomplete-explanation"];
}
