import * as os from "node:os";
import * as vscode from "vscode";
import { aggregate, gradeMcq, gradeOrdering, runPreChecks } from "./decision";
import { generateQuestion, getJudgeConfigId, judge, providerNeedsApiKey, safeJudgeFeedback } from "./llm";
import { getApiKey } from "./secrets";
import {
  getGradingMode,
  getMaxFollowups,
  getMinAnswerLength,
  getNonCriticalPassFraction,
  getProvider,
  insertedRange,
  setQuizActive,
  state,
  subscribeQuizBypass,
  takeQuizBypass,
} from "./state";
import { findCard, gradedScore, logReview, misconceptionsFor, rememberCheck, scheduleReview } from "./memory/remember";
import { addAttempt, saveMisgradeReport } from "./store";
import { asksAnother, questionCredit, reviewOutcome, STEPPED_DOWN_CREDIT, totalQuestions, type ReviewResult } from "./memory/reviewBudget";
import { highlightCode } from "./codeHighlight";
import { fallbackKind, isOpenGoal } from "./sizing/goals";
import type { AttemptOutcome, AttemptRecord, AttemptSource, CriterionVerdict, GeneratedQuestion, QuestionGoal, QuestionKind, ReviewTarget } from "./types";
import { sameCode } from "./debugCode";
import { canRunDebugLocally, runDebugCases } from "./debugRun";
import type { DocumentLock } from "./documentLock";
import { createQuizPanel, type Explanation, type QuizAction, type QuizView } from "./quizPanel";
import { dueWords, questionList } from "./quizText";
import { newDashboardCheckId } from "./dashboard/service";
import { resolveGuardHome } from "./agentProtocol";
import { dogfoodFilePath, readDogfoodSettings, recordDogfoodCheck, workspaceRelativePath } from "./dogfood";

let missingApiKeyHintShown = false;

function noteDogfood(
  context: vscode.ExtensionContext | undefined,
  event: { source?: string; outcome: string; language?: string; conceptTags?: string[]; filePath?: string },
): void {
  try {
    const version = typeof context?.extension.packageJSON.version === "string"
      ? context.extension.packageJSON.version
      : "unknown";
    const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    recordDogfoodCheck(
      dogfoodFilePath(resolveGuardHome(process.env.COMPREHENSION_GUARD_HOME, os.homedir())),
      {
        extensionVersion: version,
        editor: vscode.env.appName,
        editorVersion: vscode.version,
        os: process.platform,
        settings: readDogfoodSettings(vscode.workspace.getConfiguration("comprehensionGuard")),
      },
      {
        timestamp: Date.now(),
        source: event.source ?? "unknown",
        outcome: event.outcome,
        language: event.language ?? "",
        conceptTags: event.conceptTags ?? [],
        filePath: workspaceRelativePath(event.filePath, roots),
      },
    );
  } catch {
    // A dogfood log must not change the check result.
  }
}

function noteDemoQuestion(question: GeneratedQuestion): void {
  if (process.env.CG_DEMO !== "1") return;
  (globalThis as { __cgDemoQuestion?: GeneratedQuestion }).__cgDemoQuestion = question;
}

/**
 * A scripted multiple-choice question for the recorded demo. Set by the demo
 * launcher via CG_DEMO_QUESTION so the check runs with no API key. Returns
 * undefined outside the demo or when nothing was provided.
 */
function demoQuestion(): GeneratedQuestion | undefined {
  if (process.env.CG_DEMO !== "1") return undefined;
  const raw = process.env.CG_DEMO_QUESTION;
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as {
      question?: string;
      options?: string[];
      correctIndex?: number;
      explanation?: string;
      conceptTags?: string[];
    };
    if (
      !parsed.question ||
      !Array.isArray(parsed.options) ||
      parsed.options.length < 2 ||
      typeof parsed.correctIndex !== "number"
    ) {
      return undefined;
    }
    return {
      kind: "multiple-choice",
      question: parsed.question,
      referenceAnswer: parsed.explanation ?? "",
      criteria: [],
      options: parsed.options,
      correctIndex: parsed.correctIndex,
      conceptTags: parsed.conceptTags ?? [],
    };
  } catch {
    return undefined;
  }
}

/** Result screens stay until the student clicks. A submit left on the result screen is ignored. */
async function waitForResultClick(view: QuizView): Promise<QuizAction> {
  while (true) {
    const action = await waitForQuizAction(view);
    if (action.type !== "submit") {
      return action;
    }
  }
}

/** Empty for a debug question: its reference is the original code, which is put back in the editor. */
function explanationsOf(question: GeneratedQuestion): Explanation[] {
  const text = question.referenceAnswer.trim();
  return text && question.kind !== "debug" ? [{ question: question.question, text }] : [];
}

function answerText(question: GeneratedQuestion, action: QuizAction | undefined): string | undefined {
  if (action?.type !== "submit") {
    return undefined;
  }
  return question.kind === "multiple-choice" ? question.options?.[action.selectedIndex ?? -1] : action.answer?.trim() || undefined;
}

/** The answer as History shows it. Empty when nothing was submitted. */
function savedAnswer(question: GeneratedQuestion, action: QuizAction | undefined): string {
  return question.kind === "ordering" && action?.type === "submit"
    ? (action.order ?? []).map((index) => question.items?.[index] ?? String(index)).join(" → ")
    : answerText(question, action) ?? "";
}

function correctAnswer(question: GeneratedQuestion): string[] {
  if (question.kind === "multiple-choice") {
    const option = question.options?.[question.correctIndex ?? -1];
    return option ? [option] : [];
  }
  return question.kind === "ordering" ? (question.correctOrder ?? []).flatMap((index) => question.items?.[index] ?? []) : [];
}

export type GateMeta = {
  source?: AttemptSource;
  filePath?: string;
  recall?: boolean;
  /** One id for every question asked about the same edit. */
  groupId?: string;
  shape?: "general" | "chunk";
  topic?: string;
  /** The function this question is about. Absent when the check covers more than one. */
  target?: ReviewTarget;
  /** 1-based question index and total questions in this change. */
  progress?: { index: number; total: number };
  editor?: vscode.TextEditor;
  range?: vscode.Range;
  lock?: DocumentLock;
  /** Question request started before the panel, so generation overlaps detection. */
  prepared?: Promise<GeneratedQuestion>;
  kind?: GeneratedQuestion["kind"];
};

export type QuestionRequest = {
  context: vscode.ExtensionContext;
  snippet: string;
  language: string;
  kind?: QuestionKind;
  /** The model picks one of these. See `allowedKindsFor`. */
  allowedKinds?: QuestionKind[];
  goal?: QuestionGoal;
  concept?: string;
  questionContext?: string;
};

/**
 * Asks the model for a question immediately. Paste, inline, and agent checks
 * call this before they finish inserting or reverting, so the model works during that time.
 */
export function beginQuestion(request: QuestionRequest): Promise<GeneratedQuestion> {
  const { context, snippet, language, kind, allowedKinds, goal, concept, questionContext } = request;
  const provider = getProvider();
  // A requested kind is fixed by the caller. Otherwise the model chooses from the
  // allowed kinds. With neither, the saved grading mode is used.
  const mode = kind === "free-text" ? "free-text" : kind ? "multiple-choice" : getGradingMode();
  return (async () => {
    const scripted = demoQuestion();
    if (scripted) return scripted;
    const key = providerNeedsApiKey(provider) ? await getApiKey(context, provider) : "local";
    if (!key?.trim()) {
      throw Object.assign(new Error("missing-key"), { code: "missing-key" });
    }
    if (!kind && allowedKinds && allowedKinds.length > 0) {
      try {
        return await generateQuestion({ context, snippet, language, mode, allowedKinds, goal, concept, questionContext });
      } catch {
        // The plainest goal, in one fixed format, is the most likely to work.
        const fallback = fallbackKind(allowedKinds);
        return generateQuestion({
          context,
          snippet,
          language,
          mode: fallback === "free-text" ? "free-text" : "multiple-choice",
          kind: fallback,
          concept,
        });
      }
    }
    return generateQuestion({ context, snippet, language, mode, kind, goal, concept, questionContext });
  })();
}

function isMissingKey(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "missing-key";
}

type DebugPlant = {
  editor: vscode.TextEditor;
  range: vscode.Range;
  original: string;
  dispose: () => void;
};

/**
 * Runs the comprehension check for a snippet of code.
 *
 * The panel opens immediately and shows the question the model returns.
 * Generation starts early, so it overlaps detection. If the model cannot
 * answer, the min-length fallback gate runs. Without extension context, that
 * fallback runs directly.
 */
export async function runComprehensionGate(
  snippet: string,
  context?: vscode.ExtensionContext,
  language?: string,
  meta?: GateMeta,
): Promise<boolean> {
  const owned = !state.quizActive;
  if (owned) {
    setQuizActive(true);
  }
  try {
    return await runComprehensionGateBody(snippet, context, language, meta);
  } finally {
    if (owned) {
      setQuizActive(false);
    }
  }
}

async function runComprehensionGateBody(
  snippet: string,
  context?: vscode.ExtensionContext,
  language?: string,
  meta?: GateMeta,
): Promise<boolean> {
  if (!context) {
    return fallbackGate(snippet, language);
  }

  const mode = getGradingMode();
  const lang = language ?? "";
  const view = createQuizPanel(snippet, lang, context.extensionUri, meta?.progress);
  let nextAction = waitForQuizAction(view);
  const prepared = meta?.prepared ?? beginQuestion({ context, snippet, language: lang, kind: meta?.kind });
  const raced = await Promise.race([
    nextAction.then((action) => ({ kind: "action" as const, action })),
    prepared.then(
      (question) => ({ kind: "question" as const, question }),
      (err: unknown) => ({ kind: "error" as const, err }),
    ),
  ]);

  if (raced.kind === "action") {
    view.close();
    if (raced.action.type === "cancel") {
      vscode.window.setStatusBarMessage(
        "Comprehension Guard: quiz closed. The code was removed.",
        4000,
      );
      return false;
    }
    vscode.window.setStatusBarMessage(
      "Comprehension Guard: bypassed. The code stays and is not counted as correct.",
      4000,
    );
    return true;
  }

  if (raced.kind === "error") {
    if (isMissingKey(raced.err) && !missingApiKeyHintShown) {
      missingApiKeyHintShown = true;
      void vscode.window.showInformationMessage(
        "Comprehension Guard: set an API key to enable LLM grading (command: Comprehension Guard: Set API Key).",
      );
    }
    const reason = raced.err instanceof Error ? raced.err.message : String(raced.err);
    if (!isMissingKey(raced.err)) {
      void vscode.window.showWarningMessage(
        "Comprehension Guard: could not generate a question (" + reason.slice(0, 120) + "). A short explanation check is open instead.",
      );
    }
    return fallbackGate(snippet, language, context.extensionUri, view, nextAction, context, meta);
  }

  let question = raced.question;
  noteDemoQuestion(question);
  view.showQuestion(question);
  const debug = question.kind === "debug"
    ? await beginDebug(meta, snippet, question.buggyCode ?? "")
    : undefined;

  /* Highlight the pasted lines in the active editor for the duration of the quiz */
  const pasteDecoration = meta?.editor && meta.range && question.kind !== "debug"
    ? highlightCode(meta.editor, meta.range)
    : undefined;

  let followups = 0;
  let followUpQuestions = 0;
  const maxFollowups = getMaxFollowups();
  const judgeConfigId = getJudgeConfigId();

  let eliminatedChoices: number[] = [];
  let mcqAttempt = 0;
  let lastStudentAnswer = "";
  let lastFeedback = "";
  let lastMisconception = "";
  let lastCriterionResults: AttemptRecord["criterionResults"];
  let dashboardCheckId = newDashboardCheckId();
  let assessed = false;
  let lastScoreOverride: number | undefined;
  /** An open question was missed, and the student is now on the tracing question that follows it. */
  let steppedDown = false;
  let steppingDown = false;
  /** Whether every tracing answer since then passed. Undefined until one is recorded. */
  let tracedAfterMiss: boolean | undefined;
  const canStepDown = () => !steppedDown && assessed && isOpenGoal(question.goal, question.kind);
  const asked = [question.question];
  /** An easier question on the same code. It leaves out what was already asked. */
  const writeFollowUp = async (): Promise<GeneratedQuestion> => {
    const next = await generateQuestion({
      context,
      snippet,
      language: lang,
      mode,
      kind: "multiple-choice",
      goal: "trace",
      concept: question.concept,
      questionContext: question.context,
      avoid: [...asked],
    });
    asked.push(next.question);
    return next;
  };
  /**
   * Explanations of the questions that were missed. They are shown once the check is decided,
   * because an earlier look would give away the easier question that follows on the same code.
   */
  const missedExplanations: Explanation[] = [];
  const noteMissedQuestion = (): void => {
    missedExplanations.push(...explanationsOf(question));
  };
  /** For the screen after the last try. Empty when a tracing question is still to come. */
  const finalMissExplanations = (): Explanation[] => {
    if (canStepDown()) {
      return [];
    }
    noteMissedQuestion();
    return missedExplanations;
  };
  const resetDashboardQuestion = () => {
    dashboardCheckId = newDashboardCheckId();
    assessed = false;
    lastStudentAnswer = ""; lastFeedback = ""; lastMisconception = "";
    lastCriterionResults = undefined;
    lastScoreOverride = undefined;
  };

  const recordAttempt = async (
    passed: boolean,
    outcome: AttemptOutcome,
    criterionResults?: AttemptRecord["criterionResults"],
    scoreOverride?: number,
  ): Promise<void> => {
    // The format of this question, not the saved grading mode. A guess is far likelier to pass multiple choice.
    const askedMode = question.kind === "multiple-choice" ? "multiple-choice" : "free-text";
    const draft: AttemptRecord = {
      timestamp: Date.now(),
      language: lang,
      charCount: snippet.length,
      mode: askedMode,
      conceptTags: question.conceptTags,
      goal: question.goal,
      concept: question.concept,
      criterionResults,
      passed,
      outcome,
      followups,
      judgeConfigId,
      appealed: outcome === "disputed",
      source: meta?.source,
      filePath: meta?.filePath,
      topic: meta?.topic,
      target: meta?.target,
      misconceptions: misconceptionsFor({ mode: askedMode, passed, criterionResults }),
    };
    // A dispute counts as correct, so the grader's failed criteria must not set its score.
    draft.score = outcome === "ungraded" ? undefined : outcome === "disputed" ? 1 : scoreOverride ?? gradedScore(draft);
    await addAttempt(context, draft);
    let masteryAfter: number | undefined;
    if (outcome === "pass" || outcome === "fail" || outcome === "disputed") {
      masteryAfter = await rememberCheck(context, draft, { schedule: !steppedDown && !steppingDown });
      if (steppedDown) {
        tracedAfterMiss = passed && tracedAfterMiss !== false;
      }
    }
    const ungraded = outcome === "ungraded";
    const applicable = (criterionResults ?? []).filter(c => c.verdict !== "n/a");
    const displayScore = !assessed || ungraded || !["pass", "fail"].includes(outcome) ? null
      : scoreOverride ?? (applicable.length ? applicable.filter(c => c.verdict === "pass").length / applicable.length : passed ? 1 : 0);
    const recordedOutcome = ungraded || (!assessed && outcome === "fail") ? "ungraded" : outcome;
    await logReview(context, {
      eventId: dashboardCheckId,
      concepts: draft.conceptTags,
      topic: meta?.topic,
      eventKind: outcome === "bypass" ? "bypass" : outcome === "explained" ? "explain" : meta?.recall ? "recall" : "check",
      source: draft.source,
      mode: question.kind,
      goal: question.goal,
      shape: meta?.shape ?? "general",
      groupId: meta?.groupId,
      outcome: recordedOutcome,
      score: displayScore === null ? undefined : displayScore,
      passed: recordedOutcome === "pass" || recordedOutcome === "disputed" ? true : recordedOutcome === "fail" ? false : undefined,
      followups: draft.followups,
      masteryAfter,
      filePath: draft.filePath,
      question: question.question,
      studentAnswer: lastStudentAnswer,
      feedback: ungraded ? "Grader could not decide." : outcome === "explained" ? "Explanation requested." : outcome === "pass" || outcome === "disputed" ? "Correct." : lastFeedback,
      misconception: outcome === "fail" ? lastMisconception : "",
      askedForExplanation: outcome === "explained",
      explanation: outcome === "explained" ? question.referenceAnswer : "",
      judgeConfigId: draft.judgeConfigId,
    });
    if (ungraded) {
      dashboardCheckId = newDashboardCheckId();
      assessed = false; lastScoreOverride = undefined; lastCriterionResults = undefined;
    }
    noteDogfood(context, {
      source: draft.source,
      outcome,
      language: draft.language,
      conceptTags: draft.conceptTags,
      filePath: draft.filePath,
    });
  };

  /** Count the appeal first. The report upload must not decide whether it was saved. */
  const finishDispute = async (
    answer: string,
    criterionResults?: AttemptRecord["criterionResults"],
  ): Promise<true> => {
    try {
      await recordAttempt(true, "disputed", criterionResults);
    } catch {
      view.close();
      void vscode.window.showWarningMessage(
        "Comprehension Guard: the appeal could not be saved.",
      );
      return true;
    }
    let detail = "Saved on this computer.";
    try {
      const reported = await saveMisgradeReport(context, {
        timestamp: Date.now(),
        language: lang,
        question: question.question,
        studentAnswer: answer.trim() || lastStudentAnswer,
        feedback: lastFeedback,
        snippetPreview: snippet.slice(0, 2000),
        conceptTags: question.conceptTags,
        judgeConfigId,
      });
      detail = reported.detail;
    } catch {
      detail = "The report could not be saved.";
    }
    view.close();
    void vscode.window.showInformationMessage(
      "Comprehension Guard: counted as correct. " + detail,
    );
    return true;
  };

  if (question.kind === "debug" && !debug) {
    view.showFeedback({ message: "Could not place the buggy code in the editor." });
    await recordAttempt(false, "fail");
    view.close();
    return false;
  }
  try {
    // eslint-disable-next-line no-constant-condition
    let usePending = true;
    while (true) {
      const payload = usePending ? await nextAction : await waitForQuizAction(view);
      usePending = false;

      if (payload.type === "explain") {
        await restoreDebug(debug);
        followups += 1;
        const explanation = question.referenceAnswer.trim();
        view.showFeedback({
          message: explanation
            ? "Explanation: " + explanation
            : "No explanation was generated for this check. The code stays.",
          explained: true,
          // Misses use the retry counter. The explanation screen still offers the follow-up.
          allowNextQuestion: followUpQuestions < maxFollowups,
        });
        await recordAttempt(false, "explained");
        vscode.window.setStatusBarMessage(
          "Comprehension Guard: explanation shown. The code stays and is not counted as correct.",
          5000,
        );
        const nextAction = await view.waitForSubmit();
        if (process.env.CG_DEMO === "1" && nextAction.type === "next_question") {
          view.close();
          return false;
        }
        if (nextAction.type === "next_question" && followUpQuestions < maxFollowups) {
          followUpQuestions += 1;
          view.showWriting();
          try {
            question = await writeFollowUp();
            resetDashboardQuestion();
          } catch {
            view.showFeedback({
              message: "Could not generate a follow-up question. Please close the panel.",
            });
            await view.waitForSubmit();
            view.close();
            return true;
          }
          view.showQuestion(question);
          continue;
        }
        view.close();
        return true;
      }

      if (payload.type === "bypass") {
        await restoreDebug(debug);
        await recordAttempt(false, "bypass");
        view.close();
        vscode.window.setStatusBarMessage(
          "Comprehension Guard: bypassed. The code stays and is not counted as correct.",
          4000,
        );
        return true;
      }

      if (payload.type === "dispute") {
        return finishDispute(payload.answer ?? "", lastCriterionResults);
      }

      if (payload.type === "cancel") {
        await restoreDebug(debug);
        try {
          await recordAttempt(false, "fail");
        } catch {
          // Closing still has to fail the check so the held code is removed.
        }
        view.close();
        vscode.window.setStatusBarMessage(
          "Comprehension Guard: quiz closed. The code was removed.",
          4000,
        );
        return false;
      }

      if (payload.type === "next_question") {
        // The recorded demo has one canned question. Next Question ends the
        // check and the caller removes the code, instead of asking the model.
        if (process.env.CG_DEMO === "1") {
          view.close();
          return false;
        }
        /* User clicked "Next Question" after a wrong answer.  Generate a fresh
           follow-up question and show it.  followups was already incremented
           when the wrong answer was detected, so we don't touch it here. */
        const stepDown = canStepDown();
        if (followups >= maxFollowups && !stepDown) {
          await recordAttempt(false, "fail");
          view.close();
          return false;
        }
        let replacement: GeneratedQuestion;
        view.showWriting();
        try {
          replacement = await writeFollowUp();
        } catch {
          // Only a generation failure stays on this question. Recording or restoring
          // the editor must not be reported as a failed follow-up, or the same event
          // id would be finalized again on the next attempt.
          view.showFeedback({
            message: "Could not generate a follow-up question. Please try explaining the code or close the panel.",
          });
          continue;
        }
        // The function's review card moves once for the pair, when the tracing question is done.
        steppingDown = stepDown;
        if (assessed) {
          await recordAttempt(false, "fail", lastCriterionResults, lastScoreOverride);
          noteMissedQuestion();
        }
        if (stepDown) {
          steppingDown = false;
          steppedDown = true;
          followups = 0;
        }
        if (question.kind === "debug") {
          await restoreDebug(debug);
          meta?.lock?.resume();
        }
        question = replacement;
        eliminatedChoices = [];
        mcqAttempt = 0;
        resetDashboardQuestion();
        view.showQuestion(question);
        continue;
      }

      lastStudentAnswer = (payload.answer ?? "").trim();

      if (question.kind === "debug" && debug) {
        assessed = true;
        const actual = debug.editor.document.getText(debug.range);
        const graded = await gradeDebugEdit(context, question, actual, lang, snippet);
        lastScoreOverride = graded.score;
        lastMisconception = graded.misconception;
        if (graded.ungraded) {
          await recordAttempt(false, "ungraded");
          view.showFeedback({
            message: "Grading failed, so this answer was not scored. Try again, or bypass.",
            passed: false,
            allowDispute: false,
            allowNextQuestion: false,
          });
          continue;
        }
        if (graded.passed) {
          debug.dispose();
          meta?.lock?.resume();
          view.showFeedback({ message: "Correct! The code has been accepted.", passed: true, explanations: missedExplanations });
          const click = await waitForResultClick(view);
          if (click.type === "cancel") {
            await recordAttempt(false, "fail");
            view.close();
            return false;
          }
          if (click.type === "bypass") {
            await recordAttempt(false, "bypass");
            view.close();
            return true;
          }
          await recordAttempt(true, "pass", undefined, 1);
          view.close();
          return true;
        }
        followups += 1;
        lastFeedback = graded.missed.length > 0
          ? graded.missed.map((item) => item.text).join(" ")
          : "That is not the original behavior yet. Keep editing the code in the editor.";
        if (followups <= maxFollowups) {
          view.showFeedback({
            message: lastFeedback,
            missed: graded.missed,
            allowDispute: true,
            passed: false,
            allowNextQuestion: followups < maxFollowups,
          });
          continue;
        }
        await restoreDebug(debug);
        view.showFeedback({
          message: lastFeedback,
          missed: graded.missed,
          allowDispute: true,
          passed: false,
          allowRetry: false,
          allowNextQuestion: true,
        });
        const click = await waitForResultClick(view);
        if (click.type === "bypass") {
          await recordAttempt(false, "bypass");
          view.close();
          return true;
        }
        if (click.type === "dispute") {
          return finishDispute(lastStudentAnswer);
        }
        await recordAttempt(false, "fail", undefined, 0);
        view.close();
        return false;
      }

      if (question.kind === "multiple-choice") {
        const selectedIndex = payload.selectedIndex;
        if (selectedIndex === undefined) {
          view.showFeedback({ message: "Please select an option before submitting." });
          continue;
        }

        const ok = gradeMcq(question, selectedIndex);
        assessed = true;
        lastStudentAnswer = question.options?.[selectedIndex] ?? String(selectedIndex);
        mcqAttempt += 1;
        const allowedAttempts = Math.max(1, (question.options?.length ?? 4) - 2);
        if (ok) {
          const score = 1 / mcqAttempt;
          view.showFeedback({ message: "Correct! The code has been accepted.", passed: true, explanations: missedExplanations });
          const click = await waitForResultClick(view);
          if (click.type === "cancel") {
            await recordAttempt(false, "fail", undefined, 0);
            view.close();
            return false;
          }
          if (click.type === "bypass") {
            await recordAttempt(false, "bypass");
            view.close();
            return true;
          }
          await recordAttempt(true, "pass", undefined, score);
          view.close();
          return true;
        }

        followups += 1;
        lastFeedback = "That option is not correct.";
        if (!eliminatedChoices.includes(selectedIndex)) {
          eliminatedChoices.push(selectedIndex);
        }

        if (mcqAttempt < allowedAttempts) {
          view.showQuestion(question, undefined, eliminatedChoices);
          view.showFeedback({
            message: lastFeedback,
            allowDispute: true,
            passed: false,
            allowNextQuestion: true,
          });
          continue;
        }

        view.showFeedback({
          message: lastFeedback,
          allowDispute: true,
          passed: false,
          allowRetry: false,
          allowNextQuestion: true,
          explanations: finalMissExplanations(),
        });
        if (canStepDown()) {
          continue;
        }
        const click = await waitForResultClick(view);
        if (click.type === "bypass") {
          await recordAttempt(false, "bypass");
          view.close();
          return true;
        }
        if (click.type === "dispute") {
          return finishDispute(lastStudentAnswer);
        }
        await recordAttempt(false, "fail", undefined, 0);
        view.close();
        return false;
      }

      if (question.kind === "ordering") {
        const order = payload.order ?? [];
        const score = gradeOrdering(question, order);
        lastScoreOverride = score;
        assessed = true;
        lastStudentAnswer = order.map(i => question.items?.[i] ?? String(i)).join(" → ");
        const ok = score >= 0.999;
        if (ok) {
          view.showFeedback({ message: "Correct! The code has been accepted.", passed: true, explanations: missedExplanations });
          const click = await waitForResultClick(view);
          if (click.type === "cancel") {
            await recordAttempt(false, "fail", undefined, score);
            view.close();
            return false;
          }
          if (click.type === "bypass") {
            await recordAttempt(false, "bypass");
            view.close();
            return true;
          }
          await recordAttempt(true, "pass", undefined, score);
          view.close();
          return true;
        }
        followups += 1;
        lastFeedback = "That order is not quite right. Move the steps and try again.";
        if (followups <= maxFollowups) {
          view.showFeedback({ message: lastFeedback, allowDispute: true, passed: false, allowNextQuestion: followups < maxFollowups });
          continue;
        }
        view.showFeedback({
          message: lastFeedback,
          allowDispute: true,
          passed: false,
          allowRetry: false,
          allowNextQuestion: true,
          explanations: finalMissExplanations(),
        });
        const click = await waitForResultClick(view);
        if (click.type === "bypass") {
          await recordAttempt(false, "bypass");
          view.close();
          return true;
        }
        if (click.type === "dispute") {
          return finishDispute(lastStudentAnswer);
        }
        await recordAttempt(false, "fail", undefined, score);
        view.close();
        return false;
      }

      const answer = (payload.answer ?? "").trim();
      const preChecks = runPreChecks(answer, snippet, getMinAnswerLength());
      const blocking = preChecks.filter((c) => c.blocking);
      if (blocking.length > 0) {
        view.showFeedback({ message: blocking.map((c) => c.message).join(" ") });
        continue;
      }

      view.beginGrade();
      const gradeAbort = new AbortController();
      let stopInterrupt = () => {};
      let res;
      try {
        const judged = judge({
          context,
          snippet,
          language: lang,
          question,
          studentAnswer: payload.answer ?? "",
          signal: gradeAbort.signal,
        });
        const interrupted = new Promise<"cancel" | "bypass">((resolve) => {
          stopInterrupt = view.onInterrupt((kind) => {
            gradeAbort.abort();
            resolve(kind);
          });
        });
        const winner = await Promise.race([
          judged.then((result) => ({ kind: "judge" as const, result })),
          interrupted.then((kind) => ({ kind: "interrupt" as const, interrupt: kind })),
        ]);
        if (winner.kind === "interrupt") {
          if (winner.interrupt === "bypass") {
            await recordAttempt(false, "bypass");
            view.close();
            return true;
          }
          try {
            await recordAttempt(false, "fail");
          } catch {
            // Closing still has to fail the check so the held code is removed.
          }
          view.close();
          vscode.window.setStatusBarMessage(
            "Comprehension Guard: quiz closed. The code was removed.",
            4000,
          );
          return false;
        }
        res = winner.result;
      } finally {
        stopInterrupt();
        view.endGrade();
      }

      const interrupt = takeQuizBypass() ? "bypass" : view.pollInterrupt();
      if (interrupt === "bypass") {
        await recordAttempt(false, "bypass");
        view.close();
        vscode.window.setStatusBarMessage(
          "Comprehension Guard: bypassed. The code stays and is not counted as correct.",
          4000,
        );
        return true;
      }
      if (interrupt === "cancel") {
        try {
          await recordAttempt(false, "fail");
        } catch {
          // Closing still has to fail the check so the held code is removed.
        }
        view.close();
        vscode.window.setStatusBarMessage(
          "Comprehension Guard: quiz closed. The code was removed.",
          4000,
        );
        return false;
      }

      if (res.kind === "decided") {
        lastMisconception = res.misconception ?? "";
      }

      if (res.kind === "no_decision") {
        await recordAttempt(false, "ungraded");
        view.showFeedback({
          message: "Grading failed, so this answer was not scored. Try again, or bypass.",
          passed: false,
          allowDispute: false,
          allowNextQuestion: false,
        });
        continue;
      }

      const agg = aggregate(
        question.criteria,
        res.verdicts,
        getNonCriticalPassFraction(),
      );

      const criterionResults = mapCriterionResults(res.verdicts);
      assessed = true;
      lastCriterionResults = criterionResults;

      if (agg.outcome === "pass") {
        view.showFeedback({ message: "Correct! The code has been accepted.", passed: true, explanations: missedExplanations });
        const click = await waitForResultClick(view);
        if (click.type === "cancel") {
          await recordAttempt(false, "fail", criterionResults);
          view.close();
          return false;
        }
        if (click.type === "bypass") {
          await recordAttempt(false, "bypass");
          view.close();
          return true;
        }
        await recordAttempt(true, "pass", criterionResults);
        view.close();
        return true;
      }

      followups += 1;
      lastFeedback = missFeedback(question, res.verdicts, res.feedback);

      if (followups <= maxFollowups) {
        view.showFeedback({
          message: lastFeedback,
          allowDispute: true,
          passed: false,
          allowNextQuestion: followups < maxFollowups || canStepDown(),
        });
        continue;
      }

      view.showFeedback({
        message: lastFeedback,
        allowDispute: true,
        passed: false,
        allowRetry: false,
        allowNextQuestion: true,
        explanations: finalMissExplanations(),
      });
      if (canStepDown()) {
        // The next click opens the tracing question. Every other choice is handled above as usual.
        continue;
      }
      const click = await waitForResultClick(view);
      if (click.type === "bypass") {
        await recordAttempt(false, "bypass");
        view.close();
        return true;
      }
      if (click.type === "dispute") {
        return finishDispute(lastStudentAnswer, criterionResults);
      }
      await recordAttempt(false, "fail", criterionResults);
      view.close();
      return false;
    }
  } finally {
    /* Dispose here — and ONLY here — so the green decoration persists across all
       question/feedback cycles and is removed exactly once when the quiz ends. */
    pasteDecoration?.dispose();
    if (steppedDown && meta?.target) {
      // One move for both questions. Leaving before the tracing question was passed is still a miss.
      const passed = tracedAfterMiss === true;
      try {
        await scheduleReview(context, meta.target, passed ? "slipped" : "forgot", passed ? STEPPED_DOWN_CREDIT : 0, Date.now(), question.conceptTags[0]);
      } catch {
        // The result still has to reach the caller, which keeps or removes the held code.
      }
    }
  }
}

/** Submit, close the quiz tab, or Bypass. Bypass keeps the code; closing removes it. */
async function waitForQuizAction(
  view: ReturnType<typeof createQuizPanel>,
): Promise<QuizAction> {
  let bypassed = false;
  const unsubscribe = subscribeQuizBypass(() => {
    bypassed = true;
    view.close();
  });
  try {
    const payload = await view.waitForSubmit();
    if (bypassed || takeQuizBypass()) {
      return { type: "bypass" };
    }
    return payload;
  } finally {
    unsubscribe();
  }
}

/**
 * When a spaced review opens the function in the editor.
 * "start" is for questions that need the code in front of the student: nobody should have to
 * remember it line by line. "after-answer" is for questions about design or tradeoffs, which are
 * answered from memory first. Once open, the code stays open for the rest of the review.
 */
export const CODE_OPENS: Record<QuestionGoal, "start" | "after-answer"> = {
  trace: "start",
  purpose: "after-answer",
  failure: "start",
  complexity: "start",
  change: "start",
  tradeoff: "after-answer",
};

function codeOpens(question: GeneratedQuestion): "start" | "after-answer" {
  return CODE_OPENS[question.goal ?? "trace"];
}

export type SessionReview = {
  target: ReviewTarget;
  /** What the function is called and where it is, for a question asked while its code is closed. */
  place?: string;
  /** Questions to ask if none are missed. */
  planned: number;
  /** Writes one more question about the same function. Null ends the review early. */
  next: (asked: GeneratedQuestion[]) => Promise<GeneratedQuestion | null>;
  /** Opens and highlights the function. */
  reveal: (quizColumn?: vscode.ViewColumn) => Promise<vscode.Disposable>;
};

export type SessionInput = {
  snippet: string;
  filePath?: string;
  language?: string;
  /** Every question, or only the first one when `review` writes the rest. */
  questions: GeneratedQuestion[];
  source?: AttemptSource;
  groupId?: string;
  shape?: "general" | "chunk";
  topic?: string;
  recall?: boolean;
  review?: SessionReview;
};

/** Everything a session must finish on every exit: the schedule and the highlight. */
type SessionState = {
  results: ReviewResult[];
  shown?: vscode.Disposable;
  scheduled?: boolean;
};

async function scheduleOnce(context: vscode.ExtensionContext, input: SessionInput, session: SessionState): Promise<void> {
  const overall = reviewOutcome(session.results);
  if (!input.review || !overall || session.scheduled) {
    return;
  }
  session.scheduled = true;
  await scheduleReview(context, input.review.target, overall.outcome, overall.score);
}

export async function runSession(context: vscode.ExtensionContext, input: SessionInput): Promise<boolean> {
  const session: SessionState = { results: [] };
  try {
    return await runSessionQuestions(context, input, session);
  } finally {
    session.shown?.dispose();
    await scheduleOnce(context, input, session);
  }
}

async function runSessionQuestions(
  context: vscode.ExtensionContext,
  input: SessionInput,
  session: SessionState,
): Promise<boolean> {
  const firstQuestion = input.questions[0];
  if (!firstQuestion) {
    return false;
  }
  const { review } = input;
  const { results } = session;
  const reveal = async (quizColumn?: vscode.ViewColumn): Promise<void> => {
    if (!review || session.shown) {
      return;
    }
    try {
      session.shown = await review.reveal(quizColumn);
    } catch {
      // The question still stands without the editor.
    }
  };
  const asked: GeneratedQuestion[] = [];
  /** The last graded answer to each question. */
  const answers: QuizAction[] = [];
  const questionTotal = () => (review ? totalQuestions(review.planned, results) : input.questions.length);
  let upcoming: Promise<GeneratedQuestion | null> | undefined;
  let left = false;
  // Starts writing the next question as soon as it is known to be needed, so it is ready in time.
  const prepareNext = (needed: boolean): void => {
    if (review && needed && !upcoming) {
      upcoming = review.next([...asked]).catch(() => null);
    }
  };
  const takeNext = async (): Promise<GeneratedQuestion | undefined> => {
    if (!review) {
      return input.questions[asked.length];
    }
    if (!asksAnother(review.planned, results)) {
      return undefined;
    }
    prepareNext(true);
    view.showWriting();
    const next = await upcoming;
    upcoming = undefined;
    // Closed or bypassed while it was being written: the student never saw this question.
    left = view.pollInterrupt() !== undefined;
    return left ? undefined : next ?? undefined;
  };
  // Open the file first, so the quiz lands beside it.
  if (codeOpens(firstQuestion) === "start") {
    await reveal();
  }
  const view = createQuizPanel(input.snippet, input.language ?? "", context.extensionUri, {
    index: 1,
    total: questionTotal(),
  });
  const groupId = input.groupId ?? newDashboardCheckId();
  let failed = false;
  let questionIndex = 0;
  const isMissed = (index: number): boolean =>
    !results[index].solved && (results[index].missed || results[index].explained === true);
  const explanationAt = (index: number): Explanation[] =>
    explanationsOf(asked[index]).map((item) => {
      const yours = answerText(asked[index], answers[index]);
      const correct = correctAnswer(asked[index]);
      return { ...item, number: index + 1, ...(yours ? { yours } : {}), ...(correct.length > 0 ? { correct } : {}) };
    });
  /** Questions whose explanation the student has already read. */
  const read = new Set<number>();
  /**
   * Ends the session on how it went, with the explanation of every missed question not read yet.
   * Shown only then, because an earlier look would give away later questions about the same code.
   */
  const showSummary = async (): Promise<void> => {
    const missed = results.flatMap((_, index) => (isMissed(index) ? [index] : []));
    const explanations = missed.filter((index) => !read.has(index)).flatMap(explanationAt);
    // A debug question has no explanation, so there may be nothing to say.
    if (explanations.length === 0 && read.size === 0) {
      return;
    }
    // Leaving this screen open must not hold up the schedule.
    await scheduleOnce(context, input, session);
    const counted = results.filter((result) => result.score !== null || result.explained);
    const card = review && findCard(context, review.target.cardId);
    const due = card && session.scheduled ? " " + (input.topic ?? "This function") + " is due again " + dueWords(card.dueAt, Date.now()) + "." : "";
    view.showFeedback({
      message: (review ? "Review done: " : "Check done: ") + counted.filter((result) => result.solved).length + " of " + counted.length + " right",
      detail: "You missed " + questionList(missed.map((index) => index + 1)) + "." + due,
      explained: true, allowNextQuestion: false, explanations,
    });
    await waitForResultClick(view);
  };
  /** Asks one question to the end. `end` is set when that also ends the session. */
  const askQuestion = async (question: GeneratedQuestion): Promise<{ end?: boolean }> => {
    questionIndex += 1;
    asked.push(question);
    const result: ReviewResult = { missed: false, solved: false, score: null, open: isOpenGoal(question.goal, question.kind) };
    results.push(result);
    if (codeOpens(question) === "start") {
      await reveal(view.column());
    }
    const checkId = newDashboardCheckId();
    const saveUnscored = async (outcome: "bypass" | "explained" | "ungraded", feedback = "") => {
      const record: AttemptRecord = {
        timestamp: Date.now(), language: input.language ?? "", charCount: input.snippet.length,
        mode: question.kind === "multiple-choice" ? "multiple-choice" : "free-text",
        conceptTags: question.conceptTags, goal: question.goal, concept: question.concept,
        passed: false, outcome, followups: 0,
        judgeConfigId: getJudgeConfigId(), source: input.source ?? "walkthrough", filePath: input.filePath,
        topic: input.topic,
      };
      await addAttempt(context, record);
      noteDogfood(context, {
        source: record.source,
        outcome,
        language: record.language,
        conceptTags: record.conceptTags,
        filePath: record.filePath,
      });
      await logReview(context, {
        eventId: checkId,
        concepts: record.conceptTags,
        topic: input.topic,
        eventKind: outcome === "bypass" ? "bypass" : outcome === "explained" ? "explain" : input.recall ? "recall" : "check",
        source: record.source,
        mode: record.mode,
        goal: question.goal,
        shape: input.shape ?? "general",
        groupId,
        outcome,
        followups: 0,
        filePath: record.filePath,
        question: question.question,
        studentAnswer: savedAnswer(question, answers[asked.length - 1]),
        feedback,
        askedForExplanation: outcome === "explained",
        explanation: outcome === "explained" ? explanationsOf(question)[0]?.text ?? "" : "",
        judgeConfigId: record.judgeConfigId,
      });
    };
    /** Explains this question, then goes on to the next. After the last one, the summary explains it. */
    const explain = async (): Promise<{ end?: boolean }> => {
      result.explained = true;
      await saveUnscored("explained");
      await reveal(view.column());
      const index = asked.length - 1;
      const explanations = explanationAt(index);
      const more = review ? asksAnother(review.planned, results) : asked.length < input.questions.length;
      if (!more || explanations.length === 0) {
        return {};
      }
      prepareNext(true);
      read.add(index);
      view.showFeedback({ message: "Here is the explanation", explained: true, allowNextQuestion: true, explanations });
      const click = await waitForResultClick(view);
      if (click.type === "next_question") {
        return {};
      }
      view.close();
      return { end: click.type !== "cancel" };
    };
    // Without this, a closed file looks like a review that failed to open the code.
    const note = review?.place && !session.shown && codeOpens(question) === "after-answer"
      ? review.place + ". Answer from memory. The code opens after you answer."
      : undefined;
    view.showQuestion(question, { index: questionIndex, total: questionTotal() }, undefined, note);
    prepareNext(questionIndex < questionTotal());
    let action = await waitForQuizAction(view);
    if (action.type === "cancel") {
      await saveUnscored("ungraded", "Check closed before grading.");
      view.close();
      return { end: false };
    }
    if (action.type === "explain") {
      return explain();
    }
    if (action.type === "bypass") {
      await saveUnscored("bypass");
      view.close();
      return { end: true };
    }
    if (action.type !== "submit") {
      return {};
    }
    await reveal(view.column());
    let passed = false;
    let ungraded = false;
    let score = 0;
    let misconception = "";
    let missed: { text: string; evidence?: string }[] = [];
    let failMessage = FALLBACK_MISS[question.goal ?? "trace"];
    let disputed = false;
    const eliminated: number[] = [];
    let mcqAttempt = 0;
    const allowedMcq = Math.max(1, (question.options?.length ?? 4) - 2);
    let tries = 0;
    let bestPartial = 0;
    let criterionResults: AttemptRecord["criterionResults"];
    /** Copies the latest grade into the review's results. A later retry can raise the score, not undo the miss. */
    const noteResult = (): void => {
      if (ungraded) {
        return;
      }
      tries += 1;
      if (tries === 1) {
        result.missed = !passed;
      }
      if (!passed) {
        bestPartial = Math.max(bestPartial, score);
      }
      result.solved = passed;
      result.score = questionCredit(passed, tries, bestPartial);
      if (review && asksAnother(review.planned, results)) {
        prepareNext(true);
      }
    };
    const answerIndex = questionIndex - 1;
    const gradeCurrent = async (current: QuizAction): Promise<void> => {
      answers[answerIndex] = current;
      passed = false;
      ungraded = false;
      score = 0;
      misconception = "";
      missed = [];
      criterionResults = undefined;
      failMessage = FALLBACK_MISS[question.goal ?? "trace"];
      if (question.kind === "multiple-choice") {
        mcqAttempt += 1;
        passed = gradeMcq(question, current.type === "submit" ? current.selectedIndex ?? -1 : -1);
        score = passed ? 1 / mcqAttempt : 0;
        return;
      }
      if (question.kind === "ordering") {
        score = gradeOrdering(question, current.type === "submit" ? current.order ?? [] : []);
        passed = score >= 0.999;
        return;
      }
      if (question.kind === "debug") {
        return;
      }
      const res = await judge({
        context,
        snippet: input.snippet,
        language: input.language ?? "",
        question,
        studentAnswer: current.type === "submit" ? current.answer ?? "" : "",
      });
      if (res.kind === "decided") {
        passed = aggregate(question.criteria, res.verdicts, getNonCriticalPassFraction()).outcome === "pass";
        misconception = res.misconception ?? "";
        criterionResults = mapCriterionResults(res.verdicts);
        const applicable = res.verdicts.filter((item) => item.verdict !== "n/a");
        score = applicable.length === 0
          ? (passed ? 1 : 0)
          : applicable.filter((item) => item.verdict === "pass").length / applicable.length;
        if (!passed) {
          failMessage = missFeedback(question, res.verdicts, res.feedback);
        }
      } else {
        ungraded = true;
        passed = false;
      }
    };
    if (question.kind === "debug") {
      const plant = await beginDebug(input, input.snippet, question.buggyCode ?? "");
      if (!plant) {
        passed = false;
      } else {
        view.showFeedback({ message: "Edit the code in the editor, then submit again." });
        const retry = await waitForQuizAction(view);
        if (retry.type === "explain") {
          await restoreDebug(plant);
          return explain();
        }
        if (retry.type === "cancel" || retry.type === "bypass") {
          await saveUnscored(retry.type === "bypass" ? "bypass" : "ungraded");
          await restoreDebug(plant);
          view.close();
          return { end: retry.type !== "cancel" };
        }
        const graded = await gradeDebugEdit(
          context,
          question,
          plant.editor.document.getText(plant.range),
          input.language ?? "",
          input.snippet,
        );
        passed = graded.passed;
        ungraded = graded.ungraded;
        misconception = graded.misconception;
        missed = graded.missed;
        if (!passed) {
          await restoreDebug(plant);
        } else {
          plant.dispose();
        }
        score = graded.score;
      }
    } else {
      await gradeCurrent(action);
      noteResult();
    }
    while (!passed && !disputed) {
      const mcqRetry = question.kind === "multiple-choice" && mcqAttempt < allowedMcq;
      const canRetry = question.kind !== "debug" && (question.kind !== "multiple-choice" || mcqRetry);
      if (question.kind === "multiple-choice") {
        const selected = action.type === "submit" ? action.selectedIndex : undefined;
        if (selected !== undefined && !eliminated.includes(selected)) {
          eliminated.push(selected);
        }
        if (mcqRetry) {
          view.showQuestion(question, { index: questionIndex, total: questionTotal() }, eliminated);
        }
      }
      view.showFeedback({
        message: ungraded
          ? "Grading failed, so this answer was not scored."
          : question.kind === "multiple-choice"
            ? "That option is not correct."
            : missed.length > 0
              ? missed.map((item) => item.text).join(" ")
              : question.kind === "free-text"
                ? failMessage
                : "That order is not quite right. Move the steps and try again.",
        missed,
        passed: false,
        allowDispute: !ungraded,
        allowRetry: canRetry,
        allowNextQuestion: review !== undefined || questionIndex < input.questions.length || !canRetry,
      });
      const follow = await waitForQuizAction(view);
      if (follow.type === "cancel") {
        failed = true;
        action = follow;
        break;
      }
      if (follow.type === "explain") {
        return explain();
      }
      if (follow.type === "bypass") {
        await saveUnscored("bypass");
        view.close();
        return { end: true };
      }
      if (follow.type === "dispute" && !ungraded) {
        disputed = true;
        passed = true;
        score = 1;
        result.missed = false;
        result.solved = true;
        result.score = 1;
        break;
      }
      if (follow.type === "submit" && canRetry) {
        action = follow;
        if (question.kind === "debug") {
          break;
        }
        await gradeCurrent(action);
        noteResult();
        continue;
      }
      break;
    }
    if (passed && !disputed) {
      view.showFeedback({ message: input.recall ? "Correct!" : "Correct! The code has been accepted.", passed: true });
      const click = await waitForResultClick(view);
      if (click.type === "cancel") {
        view.close();
        return { end: false };
      }
      if (click.type === "bypass" || click.type === "explain") {
        await saveUnscored(click.type === "bypass" ? "bypass" : "explained");
        view.close();
        return { end: true };
      }
    }
    const record: AttemptRecord = {
      timestamp: Date.now(),
      language: input.language ?? "",
      charCount: input.snippet.length,
      mode: question.kind === "multiple-choice" ? "multiple-choice" : "free-text",
      conceptTags: question.conceptTags,
      goal: question.goal,
      concept: question.concept,
      criterionResults,
      passed,
      outcome: disputed ? "disputed" : ungraded ? "ungraded" : passed ? "pass" : "fail",
      followups: 0,
      judgeConfigId: getJudgeConfigId(),
      // Free text earns the same partial credit here as in the main check.
      score: ungraded ? undefined
        : question.kind === "free-text" && !disputed && criterionResults
          ? gradedScore({ mode: "free-text", passed, criterionResults, goal: question.goal })
          : score,
      source: input.source ?? "walkthrough",
      filePath: input.filePath,
      topic: input.topic,
      misconceptions: misconception ? [misconception] : [],
      appealed: disputed,
    };
    await addAttempt(context, record);
    noteDogfood(context, {
      source: record.source,
      outcome: record.outcome ?? (ungraded ? "ungraded" : passed ? "pass" : "fail"),
      language: record.language,
      conceptTags: record.conceptTags,
      filePath: record.filePath,
    });
    const masteryAfter = ungraded ? undefined : await rememberCheck(context, record, { schedule: !review });
    await logReview(context, {
      eventId: checkId,
      concepts: record.conceptTags,
      topic: input.topic,
      eventKind: input.recall ? "recall" : "check",
      source: record.source,
      mode: question.kind,
      goal: question.goal,
      shape: input.shape ?? "general",
      groupId,
      outcome: disputed ? "disputed" : ungraded ? "ungraded" : passed ? "pass" : "fail",
      score: ungraded ? undefined : score,
      passed: ungraded ? undefined : passed,
      followups: 0,
      masteryAfter,
      filePath: record.filePath,
      question: question.question,
      studentAnswer: savedAnswer(question, action),
      feedback: disputed
        ? "Counted as correct."
        : ungraded
        ? "Grader could not decide."
        : passed
          ? "Correct."
          : missed.length > 0
            ? missed.map((item) => item.text).join(" ")
            : question.kind === "free-text"
              ? failMessage
              : "Not quite.",
      misconception: passed || ungraded ? "" : misconception,
      askedForExplanation: false,
      explanation: "",
      judgeConfigId: record.judgeConfigId,
    });
    if (!passed) {
      failed = true;
    }
    if (action.type === "cancel") {
      view.close();
      return { end: false };
    }
    return {};
  };

  for (let question: GeneratedQuestion | undefined = firstQuestion; question; question = await takeNext()) {
    const { end } = await askQuestion(question);
    if (end !== undefined) {
      return end;
    }
  }
  if (!left) {
    await showSummary();
  }
  view.close();
  return !failed;
}

async function gradeDebugEdit(
  context: vscode.ExtensionContext,
  question: GeneratedQuestion,
  edited: string,
  language: string,
  original: string,
): Promise<{
  passed: boolean;
  ungraded: boolean;
  score: number;
  missed: { text: string; evidence?: string }[];
  misconception: string;
}> {
  const cases = question.debugCases ?? [];
  if (cases.length >= 2 && canRunDebugLocally(language)) {
    const run = await runDebugCases(edited, language, cases);
    if (run.kind === "ran") {
      const missed = run.results.filter((item) => !item.passed).map((item) => ({
        text: cases.find((entry) => entry.id === item.id)?.explanation ?? "This case failed.",
        evidence: item.evidence,
      }));
      const passed = missed.length === 0;
      return { passed, ungraded: false, score: passed ? 1 : 0, missed, misconception: "" };
    }
  }
  if (cases.length >= 2) {
    const res = await judge({
      context,
      snippet: original,
      language,
      question,
      studentAnswer: edited,
    });
    if (res.kind === "no_decision") {
      return { passed: false, ungraded: true, score: 0, missed: [], misconception: "" };
    }
    const passed = aggregate(question.criteria, res.verdicts, getNonCriticalPassFraction()).outcome === "pass";
    const missed = res.verdicts.filter((item) => item.verdict === "fail").map((item) => ({
      text: cases.find((entry) => entry.id === item.id)?.explanation ?? item.evidence,
      evidence: item.evidence,
    }));
    return { passed, ungraded: false, score: passed ? 1 : 0, missed, misconception: res.misconception ?? "" };
  }
  const passed = sameCode(edited, original);
  return { passed, ungraded: false, score: passed ? 1 : 0, missed: [], misconception: "" };
}

async function beginDebug(
  meta: GateMeta | undefined,
  original: string,
  buggy: string,
): Promise<DebugPlant | undefined> {
  if (!buggy.trim()) {
    return undefined;
  }
  const editor = meta?.editor ?? vscode.window.visibleTextEditors.find((item) => {
    return meta?.filePath !== undefined && item.document.uri.fsPath === meta.filePath;
  });
  if (!editor) {
    return undefined;
  }
  meta?.lock?.pause();
  const startRange = meta?.range ?? findSnippetRange(editor.document, original);
  if (!startRange) {
    meta?.lock?.resume();
    return undefined;
  }
  state.suppressEditGuard = true;
  let applied = false;
  try {
    applied = await editor.edit((builder) => {
      builder.replace(startRange, buggy);
    });
  } finally {
    state.suppressEditGuard = false;
  }
  if (!applied) {
    meta?.lock?.resume();
    return undefined;
  }
  let live = insertedRange(startRange.start, buggy);
  const subscription = vscode.workspace.onDidChangeTextDocument((event) => {
    if (event.document !== editor.document) {
      return;
    }
    for (const change of event.contentChanges) {
      live = shiftRange(live, change);
    }
  });
  return {
    editor,
    get range() {
      return live;
    },
    original,
    dispose() {
      subscription.dispose();
    },
  };
}

async function restoreDebug(plant: DebugPlant | undefined): Promise<void> {
  if (!plant) {
    return;
  }
  state.suppressEditGuard = true;
  try {
    await plant.editor.edit((builder) => {
      builder.replace(plant.range, plant.original);
    });
  } finally {
    state.suppressEditGuard = false;
    plant.dispose();
  }
}

function findSnippetRange(document: vscode.TextDocument, snippet: string): vscode.Range | undefined {
  const text = document.getText();
  const index = text.indexOf(snippet);
  if (index < 0) {
    return undefined;
  }
  return new vscode.Range(document.positionAt(index), document.positionAt(index + snippet.length));
}

function shiftRange(range: vscode.Range, change: vscode.TextDocumentContentChangeEvent): vscode.Range {
  return new vscode.Range(shiftPosition(range.start, change), shiftPosition(range.end, change));
}

function shiftPosition(pos: vscode.Position, change: vscode.TextDocumentContentChangeEvent): vscode.Position {
  const start = change.range.start;
  const end = change.range.end;
  if (pos.isBefore(start)) {
    return pos;
  }
  const inserted = insertedRange(start, change.text).end;
  if (pos.isAfterOrEqual(end)) {
    if (pos.line > end.line) {
      return pos.translate(inserted.line - end.line, 0);
    }
    return new vscode.Position(inserted.line, inserted.character + (pos.character - end.character));
  }
  return start;
}

function mapCriterionResults(
  verdicts: CriterionVerdict[],
): AttemptRecord["criterionResults"] {
  return verdicts.map((v) => ({ id: v.id, verdict: v.verdict }));
}

const FALLBACK_MISS: Record<QuestionGoal, string> = {
  trace: "Not quite. Look at the part of the code the question asks about and describe what it does. The answer is not shown.",
  purpose: "Not quite. Think about what would go wrong if this part were not there. The answer is not shown.",
  failure: "Not quite. Follow the code with that situation in mind, and say what the caller would see. The answer is not shown.",
  complexity: "Not quite. Look at what repeats, and how often it repeats as the input grows. The answer is not shown.",
  change: "Not quite. Find the line that decides this behavior, and check what else depends on it. The answer is not shown.",
  tradeoff: "Not quite. Describe a specific situation for this code, and say why the other approach suits it better. The answer is not shown.",
};

function missFeedback(
  question: GeneratedQuestion,
  verdicts: CriterionVerdict[],
  feedback?: string,
): string {
  const safe = safeJudgeFeedback(feedback ?? "", question);
  if (safe) {
    return safe;
  }
  const failed = new Set(verdicts.filter((item) => item.verdict === "fail").map((item) => item.id));
  const hints = question.criteria
    .filter((criterion) => failed.has(criterion.id))
    .map((criterion) => criterion.hint?.trim() ?? "")
    .filter((hint) => hint.length > 0);
  return hints.length > 0 ? hints.join(" ") : FALLBACK_MISS[question.goal ?? "trace"];
}

/**
 * Deterministic min-length gate, shown in the same webview as the LLM quiz.
 * Used when there is no API key or question generation fails.
 */
async function fallbackGate(
  snippet: string,
  language?: string,
  extensionUri?: vscode.Uri,
  existing?: QuizView,
  pending?: Promise<QuizAction>,
  context?: vscode.ExtensionContext,
  meta?: GateMeta,
): Promise<boolean> {
  const minAnswerLength = getMinAnswerLength();
  const view = existing ?? createQuizPanel(snippet, language ?? "", extensionUri, meta?.progress);
  let usePending = pending !== undefined;
  const prompt = "Local explanation check (not graded): What does this code do? Explain it in your own words to insert it.";
  const recordFallback = async (
    outcome: "ungraded" | "bypass" | "explained",
    answer: string,
    feedback: string,
  ): Promise<void> => {
    if (!context) return;
    // A length check is not evidence of correctness. Preserve it in History
    // without updating mastery, recall, or scored-attempt statistics.
    await logReview(context, {
      eventId: newDashboardCheckId(),
      concepts: [],
      topic: meta?.topic,
      eventKind: outcome === "bypass" ? "bypass" : outcome === "explained" ? "explain" : "check",
      source: meta?.source,
      mode: "fallback",
      shape: meta?.shape,
      groupId: meta?.groupId,
      outcome,
      followups: 0,
      filePath: meta?.filePath,
      question: prompt,
      studentAnswer: answer,
      feedback,
      askedForExplanation: outcome === "explained",
    });
    noteDogfood(context, {
      source: meta?.source,
      outcome,
      language,
      conceptTags: [],
      filePath: meta?.filePath,
    });
  };
  view.showQuestion({
    kind: "free-text",
    question: prompt,
    referenceAnswer: "",
    criteria: [],
    conceptTags: [],
  });

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const payload = usePending && pending ? await pending : await waitForQuizAction(view);
    usePending = false;

    if (payload.type === "explain") {
      await recordFallback("explained", "", "Explanation requested during an ungraded local check. No model explanation was available.");
      view.showFeedback({
        message: "No model explanation is available for this check. The code stays.",
        explained: true,
      });
      vscode.window.setStatusBarMessage(
        "Comprehension Guard: explanation requested. The code stays and is not counted as correct.",
        5000,
      );
      return true;
    }

    if (payload.type === "bypass") {
      await recordFallback("bypass", "", "Local explanation check bypassed; no assessment score.");
      view.close();
      vscode.window.setStatusBarMessage(
        "Comprehension Guard: bypassed. The code stays and is not counted as correct.",
        4000,
      );
      return true;
    }

    if (payload.type === "dispute") {
      view.showFeedback({
        message: "This check is not graded by a model, so there is no misgrade to report. Use Bypass to keep the code.",
      });
      continue;
    }

    if (payload.type === "cancel") {
      await recordFallback("ungraded", "", "Local explanation check closed before submission; no assessment score.");
      view.close();
      vscode.window.setStatusBarMessage(
        "Comprehension Guard: quiz closed. The code was removed.",
        4000,
      );
      return false;
    }

    /* Fallback gate never shows the Next Question button, so this is a no-op. */
    if (payload.type === "next_question") { continue; }

    const answer = (payload.answer ?? "").trim();
    if (answer.length < minAnswerLength) {
      view.showFeedback({
        message: `Please explain a bit more (at least ${minAnswerLength} characters) to show you understand this code.`,
      });
      continue;
    }

    await recordFallback("ungraded", answer, "Explanation accepted by the local length check. No model graded this answer; no assessment score.");
    vscode.window.setStatusBarMessage(
      "Comprehension Guard: explanation accepted without model grading. Saved as an unscored local check; desktop delivery requires Desktop Sync.",
      10000,
    );
    view.close();
    return true;
  }
}
