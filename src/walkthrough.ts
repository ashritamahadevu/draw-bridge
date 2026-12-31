import * as vscode from "vscode";
import { showCode } from "./codeHighlight";
import { readLearnerPreferences } from "./learnerPrefs";
import { generateQuestion, getJudgeConfigId } from "./llm";
import { dueCards, findCard, getCards, getMastery, moveCard, retireCard, type FunctionCard } from "./memory/remember";
import { plannedQuestions } from "./memory/reviewBudget";
import { labelOf, locate, openProject, type Located } from "./memory/reviewTarget";
import { modelKindFor } from "./heldReview";
import { conceptOf, questionKind, type LearnerPreferences } from "./sizing/chunkPolicy";
import { allowedKindsFor, fallbackKind, nextReviewGoal } from "./sizing/goals";
import { questionContext } from "./sizing/questionContext";
import type { UnitFact } from "./sizing/types";
import { state } from "./state";
import { recordPrepSet } from "./dashboard/service";
import { queuePrepSet } from "./memory/sync";
import { searchCode } from "./memory/rag";
import { runSession } from "./quiz";
import type { GeneratedQuestion, QuestionGoal, QuestionKind } from "./types";
import { hasFeature } from "./license/entitlement";
import { offerUpgrade } from "./license/session";

function projectName(): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.name;
  return folder ?? "this project";
}

export async function buildPrepSet(context: vscode.ExtensionContext, kind: "interview" | "exam"): Promise<void> {
  if (kind === "interview" && !hasFeature("interview")) {
    await offerUpgrade("Interview prep is part of DrawBridge Pro.");
    return;
  }
  const weak = getMastery(context).slice().sort((a, b) => a.mastery - b.mastery).slice(0, 3);
  const hits = searchCode(context, weak.map((row) => row.concept).join(" ") || "main", 3);
  const questions = [];
  for (const hit of hits) {
    try {
      const question = await generateQuestion({
        context,
        snippet: hit.text,
        language: "",
        mode: "free-text",
      });
      questions.push({
        question: question.question,
        referenceAnswer: question.referenceAnswer,
        conceptTags: question.conceptTags,
        excerpt: hit.text.slice(0, 400),
        path: hit.path,
      });
    } catch {
      // Skip.
    }
  }
  if (questions.length === 0) {
    void vscode.window.showWarningMessage("Comprehension Guard: index the codebase before building a prep set.");
    return;
  }
  queuePrepSet(context, kind, projectName(), questions);
  void recordPrepSet(context, kind, projectName(), questions);
  void vscode.window.showInformationMessage(
    "Comprehension Guard: saved a " + kind + " prep set (" + questions.length + " questions). judge " + getJudgeConfigId(),
  );
}

const PENDING_KEY = "comprehensionGuard.pendingReview";
/** Long enough to open a project, short enough that an old click does not surprise anyone. */
const PENDING_MS = 10 * 60 * 1000;

type PendingReview = { cardId: string; at: number };

let reviewRunning = false;

function fileName(filePath: string): string {
  return filePath.split("/").pop() ?? filePath;
}

/** Finds the function and saves what was learned: a new home if it moved, retired if it is gone. */
async function findFunction(context: vscode.ExtensionContext, card: FunctionCard): Promise<Located> {
  const located = await locate(card.target);
  if (located.kind === "found") {
    await moveCard(context, card, located.target);
  } else if (located.kind === "gone") {
    await retireCard(context, card);
  }
  return located;
}

/** Offers the most overdue function in this window's project. Functions from other projects are never mentioned. */
export async function offerLoginRecall(context: vscode.ExtensionContext): Promise<void> {
  for (const card of dueCards(context)) {
    const located = await findFunction(context, card);
    if (located.kind !== "found") {
      continue;
    }
    const choice = await vscode.window.showInformationMessage(
      "Review " + labelOf(located.target) + " in " + fileName(located.target.filePath) + "? It is due based on your last check.",
      "Review",
      "Later",
    );
    if (choice === "Review") {
      await startRecall(context, located.target.cardId);
    }
    return;
  }
}

/** Starts the review that a click in another window asked for, once its project is open here. */
export async function resumePendingReview(context: vscode.ExtensionContext): Promise<boolean> {
  const pending = context.globalState.get<PendingReview | undefined>(PENDING_KEY, undefined);
  if (!pending) {
    return false;
  }
  if (Date.now() - pending.at > PENDING_MS) {
    await context.globalState.update(PENDING_KEY, undefined);
    return false;
  }
  const card = findCard(context, pending.cardId);
  if (!card || !openProject(card.target)) {
    return false;
  }
  await context.globalState.update(PENDING_KEY, undefined);
  await startRecall(context, pending.cardId);
  return true;
}

async function offerToOpenProject(context: vscode.ExtensionContext, card: FunctionCard): Promise<void> {
  const label = labelOf(card.target);
  const choice = await vscode.window.showInformationMessage(
    label + " is in " + card.target.projectName + ". Open that project to review it?",
    "Open project",
    "Not now",
  );
  if (choice !== "Open project") {
    return;
  }
  const folder = vscode.Uri.parse(card.target.projectUri);
  try {
    await vscode.workspace.fs.stat(folder);
  } catch {
    void vscode.window.showWarningMessage(
      "Comprehension Guard: the folder for " + card.target.projectName + " was not found. It may have been moved or renamed.",
    );
    return;
  }
  await context.globalState.update(PENDING_KEY, { cardId: card.target.cardId, at: Date.now() } satisfies PendingReview);
  await vscode.commands.executeCommand("vscode.openFolder", folder, { forceNewWindow: true });
}

/**
 * The format of the next review question, given the formats already used.
 * The first one suits the function and the student. A later one is a format not used yet, when the goal has one.
 */
export function reviewKind(
  fact: UnitFact,
  prefs: LearnerPreferences,
  goal: QuestionGoal,
  used: readonly QuestionKind[],
): QuestionKind {
  // A review reads the student's real file and must not plant a bug in it.
  const usable = allowedKindsFor(goal, prefs, { unit: fact, debug: false });
  const preferred = modelKindFor(questionKind(fact, prefs));
  const first = usable.includes(preferred) ? preferred : fallbackKind(usable);
  const order = [first, ...usable.filter((kind) => kind !== first)];
  return order.find((kind) => !used.includes(kind))
    ?? order.find((kind) => kind !== used.at(-1))
    ?? first;
}

/** Older desktop builds link by name. A name shared by two functions is not enough to pick one. */
export function cardIdForTopic(context: vscode.ExtensionContext, topic: string): string | undefined {
  const matches = getCards(context).filter((card) => card.target && card.topic === topic);
  return matches.length === 1 ? matches[0].target?.cardId : undefined;
}

export async function startRecall(context: vscode.ExtensionContext, cardId: string | undefined): Promise<void> {
  const card = cardId === undefined ? undefined : findCard(context, cardId);
  if (!card) {
    void vscode.window.showWarningMessage("Comprehension Guard: that function has no saved review in this editor.");
    return;
  }
  if (!openProject(card.target)) {
    await offerToOpenProject(context, card);
    return;
  }
  if (reviewRunning || state.quizActive) {
    void vscode.window.showInformationMessage("Comprehension Guard: finish the open check first.");
    return;
  }
  reviewRunning = true;
  try {
    await reviewFunction(context, card);
  } finally {
    reviewRunning = false;
  }
}

async function reviewFunction(context: vscode.ExtensionContext, card: FunctionCard): Promise<void> {
  const label = labelOf(card.target);
  const located = await findFunction(context, card);
  if (located.kind !== "found") {
    void vscode.window.showWarningMessage(
      located.kind === "gone"
        ? "Comprehension Guard: " + label + " is no longer in this project, so its review was put away."
        : "Comprehension Guard: could not find " + label + " in " + card.target.filePath + ". Its review is still saved.",
    );
    return;
  }
  const { fact, units, target, absolutePath } = located;
  const prefs = readLearnerPreferences(context);
  const around = questionContext(fact, units);
  const write = (asked: GeneratedQuestion[]): Promise<GeneratedQuestion> => {
    const goal = nextReviewGoal(fact, prefs, asked.map((question) => question.goal ?? "trace"));
    const kind = reviewKind(fact, prefs, goal, asked.map((question) => question.kind));
    return generateQuestion({
      context,
      snippet: fact.code,
      language: fact.language,
      mode: kind === "free-text" ? "free-text" : "multiple-choice",
      kind,
      goal,
      concept: conceptOf(fact),
      questionContext: around,
      avoid: asked.map((question) => question.question),
    });
  };
  let first: GeneratedQuestion;
  const status = vscode.window.setStatusBarMessage("Comprehension Guard: writing a question about " + labelOf(target) + "…");
  try {
    first = await write([]);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    void vscode.window.showWarningMessage("Comprehension Guard: could not write a review question (" + reason.slice(0, 120) + ").");
    return;
  } finally {
    status.dispose();
  }
  await runSession(context, {
    snippet: fact.code,
    filePath: absolutePath,
    language: fact.language,
    questions: [first],
    source: "recall",
    topic: labelOf(target),
    shape: "chunk",
    recall: true,
    review: {
      target,
      place: labelOf(target) + " in " + target.filePath,
      planned: plannedQuestions(target.value, card),
      next: write,
      reveal: (quizColumn) => showCode(absolutePath, fact.startLine, fact.endLine, quizColumn),
    },
  });
}
