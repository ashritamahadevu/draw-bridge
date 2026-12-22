import * as os from "node:os";
import * as vscode from "vscode";
import { aggregate, gradeMcq, gradeOrdering, runPreChecks } from "./decision";
import { allowedKindsForPreset, fallbackKindForPreset, generateQuestion, getJudgeConfigId, judge, providerNeedsApiKey, safeJudgeFeedback } from "./llm";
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
import { gradedScore, logReview, misconceptionsFor, rememberCheck } from "./memory/remember";
import { addAttempt, saveMisgradeReport } from "./store";
import type { AttemptOutcome, AttemptRecord, AttemptSource, CriterionVerdict, GeneratedQuestion } from "./types";
import { sameCode } from "./debugCode";
import { canRunDebugLocally, runDebugCases } from "./debugRun";
import type { DocumentLock } from "./documentLock";
import { createQuizPanel, type QuizAction, type QuizView } from "./quizPanel";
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

/** Long enough to see the correct-answer screen, short enough that the code is not held. */
const PASS_HOLD_MS = 400;

export type GateMeta = {
  source?: AttemptSource;
  filePath?: string;
  recall?: boolean;
  /** One id for every question asked about the same edit. */
  groupId?: string;
  shape?: "general" | "chunk";
  topic?: string;
  /** 1-based question index and total questions in this change. */
  progress?: { index: number; total: number };
  editor?: vscode.TextEditor;
  range?: vscode.Range;
  lock?: DocumentLock;
  /** Question request started before the panel, so generation overlaps detection. */
  prepared?: Promise<GeneratedQuestion>;
  kind?: GeneratedQuestion["kind"];
};

/**
 * Asks the model for a question immediately. Paste, inline, and agent checks
 * call this before they finish inserting or reverting, so the model works during that time.
 */
export function beginQuestion(
  context: vscode.ExtensionContext,
  snippet: string,
  language: string,
  kind?: GeneratedQuestion["kind"],
  _filePath?: string,
  preset?: string,
): Promise<GeneratedQuestion> {
  const provider = getProvider();
  // A requested kind is fixed by the caller. Otherwise the model chooses a kind
  // allowed by the preset. With no preset, the saved grading mode is used.
  const mode = kind === "free-text" ? "free-text" : kind ? "multiple-choice" : getGradingMode();
  return (async () => {
    const scripted = demoQuestion();
    if (scripted) return scripted;
    const key = providerNeedsApiKey(provider) ? await getApiKey(context, provider) : "local";
    if (!key?.trim()) {
      throw Object.assign(new Error("missing-key"), { code: "missing-key" });
    }
    if (!kind && preset) {
      try {
        return await generateQuestion({
          context,
          snippet,
          language,
          mode,
          allowedKinds: allowedKindsForPreset(preset),
        });
      } catch {
        const fallback = fallbackKindForPreset(preset);
        return generateQuestion({
          context,
          snippet,
          language,
          mode: fallback === "free-text" ? "free-text" : "multiple-choice",
          kind: fallback,
        });
      }
    }
    return generateQuestion({ context, snippet, language, mode, kind });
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
  const prepared = meta?.prepared ?? beginQuestion(context, snippet, lang, meta?.kind, meta?.filePath);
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
  let pasteDecoration: vscode.TextEditorDecorationType | undefined;
  if (meta?.editor && meta?.range && question.kind !== "debug") {
    pasteDecoration = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor("diffEditor.insertedTextBackground"),
      borderColor: new vscode.ThemeColor("diffEditor.insertedTextBorder"),
      overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    });
    meta.editor.setDecorations(pasteDecoration, [meta.range]);
  }

  let followups = 0;
  const maxFollowups = getMaxFollowups();
  const judgeConfigId = getJudgeConfigId();

  let eliminatedChoices: number[] = [];
  let lastStudentAnswer = "";
  let lastFeedback = "";
  let lastMisconception = "";
  let lastCriterionResults: AttemptRecord["criterionResults"];
  let dashboardCheckId = newDashboardCheckId();
  let assessed = false;
  let lastScoreOverride: number | undefined;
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
    const draft: AttemptRecord = {
      timestamp: Date.now(),
      language: lang,
      charCount: snippet.length,
      mode,
      conceptTags: question.conceptTags,
      criterionResults,
      passed,
      outcome,
      followups,
      judgeConfigId,
      appealed: outcome === "disputed",
      source: meta?.source,
      filePath: meta?.filePath,
      topic: meta?.topic,
      misconceptions: misconceptionsFor({ mode, passed, criterionResults }),
    };
    draft.score = outcome === "ungraded" ? undefined : scoreOverride ?? gradedScore(draft);
    await addAttempt(context, draft);
    let masteryAfter: number | undefined;
    if (outcome === "pass" || outcome === "fail" || outcome === "disputed") {
      masteryAfter = await rememberCheck(context, draft);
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
      feedback: ungraded ? "Grader could not decide." : outcome === "explained" ? "Explanation requested." : outcome === "pass" ? "Correct." : lastFeedback,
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
          allowNextQuestion: followups < maxFollowups,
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
        if (nextAction.type === "next_question" && followups < maxFollowups) {
          try {
            question = await generateQuestion({ context, snippet, language: lang, mode, kind: "multiple-choice" });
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
        view.close();
        try {
          const reported = await saveMisgradeReport(context, {
            timestamp: Date.now(),
            language: lang,
            question: question.question,
            studentAnswer: payload.answer?.trim() || lastStudentAnswer,
            feedback: lastFeedback,
            snippetPreview: snippet.slice(0, 2000),
            conceptTags: question.conceptTags,
            judgeConfigId,
          });
          await recordAttempt(true, "disputed", lastCriterionResults);
          void vscode.window.showInformationMessage(
            "Comprehension Guard: counted as correct. " + reported.detail,
          );
        } catch {
          void vscode.window.showWarningMessage(
            "Comprehension Guard: counted as correct, but the result could not be saved.",
          );
        }
        return true;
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
        if (followups >= maxFollowups) {
          await recordAttempt(false, "fail");
          view.close();
          return false;
        }
        let replacement: GeneratedQuestion;
        try {
          replacement = await generateQuestion({ context, snippet, language: lang, mode, kind: "multiple-choice" });
        } catch {
          // Only a generation failure stays on this question. Recording or restoring
          // the editor must not be reported as a failed follow-up, or the same event
          // id would be finalized again on the next attempt.
          view.showFeedback({
            message: "Could not generate a follow-up question. Please try explaining the code or close the panel.",
          });
          continue;
        }
        if (assessed) await recordAttempt(false, "fail", lastCriterionResults, lastScoreOverride);
        if (question.kind === "debug") {
          await restoreDebug(debug);
          meta?.lock?.resume();
        }
        question = replacement;
        eliminatedChoices = [];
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
        if (ok) {
          await recordAttempt(true, "pass");
          view.showFeedback({ message: "Correct! The code has been accepted.", passed: true });
          await new Promise<void>((resolve) => setTimeout(resolve, PASS_HOLD_MS));
          view.close();
          return true;
        }

        followups += 1;
        lastFeedback = "That option is not correct.";
        if (!eliminatedChoices.includes(selectedIndex)) {
          eliminatedChoices.push(selectedIndex);
        }

        if (followups <= maxFollowups) {
          view.showQuestion(question, undefined, eliminatedChoices);
          continue;
        }

        await recordAttempt(false, "fail");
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
          await recordAttempt(true, "pass", undefined, score);
          view.showFeedback({ message: "Correct! The code has been accepted.", passed: true });
          await new Promise<void>((resolve) => setTimeout(resolve, PASS_HOLD_MS));
          view.close();
          return true;
        }
        followups += 1;
        lastFeedback = "That order is not quite right. Move the steps and try again.";
        if (followups <= maxFollowups) {
          view.showFeedback({ message: lastFeedback, allowDispute: true, passed: false, allowNextQuestion: followups < maxFollowups });
          continue;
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
        await recordAttempt(true, "pass", criterionResults);
        view.showFeedback({ message: "Correct! The code has been accepted.", passed: true });
        await new Promise<void>((resolve) => setTimeout(resolve, PASS_HOLD_MS));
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
          allowNextQuestion: followups < maxFollowups,
        });
        continue;
      }

      await recordAttempt(false, "fail", criterionResults);
      view.close();
      return false;
    }
  } finally {
    /* Dispose here — and ONLY here — so the green decoration persists across all
       question/feedback cycles and is removed exactly once when the quiz ends. */
    pasteDecoration?.dispose();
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

export async function runSession(
  context: vscode.ExtensionContext,
  input: {
    snippet: string;
    filePath?: string;
    language?: string;
    questions: GeneratedQuestion[];
    source?: AttemptSource;
    groupId?: string;
    shape?: "general" | "chunk";
    topic?: string;
    recall?: boolean;
  },
): Promise<boolean> {
  if (input.questions.length === 0) {
    return false;
  }
  const view = createQuizPanel(input.snippet, input.language ?? "", context.extensionUri, {
    index: 1,
    total: input.questions.length,
  });
  const groupId = input.groupId ?? newDashboardCheckId();
  let failed = false;
  let questionIndex = 0;
  for (const question of input.questions) {
    questionIndex += 1;
    const checkId = newDashboardCheckId();
    const saveUnscored = async (outcome: "bypass" | "explained" | "ungraded", feedback = "") => {
      const record: AttemptRecord = {
        timestamp: Date.now(), language: input.language ?? "", charCount: input.snippet.length,
        mode: question.kind === "multiple-choice" ? "multiple-choice" : "free-text",
        conceptTags: question.conceptTags, passed: false, outcome, followups: 0,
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
        shape: input.shape ?? "general",
        groupId,
        outcome,
        followups: 0,
        filePath: record.filePath,
        question: question.question,
        feedback,
        askedForExplanation: outcome === "explained",
        judgeConfigId: record.judgeConfigId,
      });
    };
    view.showQuestion(question, { index: questionIndex, total: input.questions.length });
    let action = await waitForQuizAction(view);
    if (action.type === "cancel") {
      await saveUnscored("ungraded", "Check closed before grading.");
      view.close();
      return false;
    }
    if (action.type === "bypass" || action.type === "explain") {
      await saveUnscored(action.type === "bypass" ? "bypass" : "explained");
      view.close();
      return true;
    }
    if (action.type !== "submit") {
      continue;
    }
    let passed = false;
    let ungraded = false;
    let score = 0;
    let misconception = "";
    let missed: { text: string; evidence?: string }[] = [];
    let failMessage = FALLBACK_MISS;
    let disputed = false;
    if (question.kind === "multiple-choice") {
      passed = gradeMcq(question, action.selectedIndex ?? -1);
      score = passed ? 1 : 0;
    } else if (question.kind === "ordering") {
      score = gradeOrdering(question, action.order ?? []);
      passed = score >= 0.999;
    } else if (question.kind === "debug") {
      const plant = await beginDebug(input, input.snippet, question.buggyCode ?? "");
      if (!plant) {
        passed = false;
      } else {
        view.showFeedback({ message: "Edit the code in the editor, then submit again." });
        const retry = await waitForQuizAction(view);
        if (retry.type === "cancel" || retry.type === "bypass" || retry.type === "explain") {
          await saveUnscored(retry.type === "bypass" ? "bypass" : retry.type === "explain" ? "explained" : "ungraded");
          await restoreDebug(plant);
          view.close();
          return retry.type !== "cancel";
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
      const res = await judge({
        context,
        snippet: input.snippet,
        language: input.language ?? "",
        question,
        studentAnswer: action.answer ?? "",
      });
      if (res.kind === "decided") {
        passed = aggregate(question.criteria, res.verdicts, getNonCriticalPassFraction()).outcome === "pass";
        misconception = res.misconception ?? "";
        if (!passed) {
          failMessage = missFeedback(question, res.verdicts, res.feedback);
        }
      } else {
        ungraded = true;
        passed = false;
      }
      score = passed ? 1 : 0;
    }
    if (!passed) {
      view.showFeedback({
        message: ungraded
          ? "Grading failed, so this answer was not scored."
          : missed.length > 0
            ? missed.map((item) => item.text).join(" ")
            : question.kind === "free-text"
              ? failMessage
              : "Not quite. The next question is coming, or try to remember this one.",
        missed,
        passed: false,
        allowDispute: !ungraded,
        allowNextQuestion: questionIndex < input.questions.length,
      });
      const follow = await waitForQuizAction(view);
      if (follow.type === "cancel") {
        failed = true;
      } else if (follow.type === "bypass" || follow.type === "explain") {
        await saveUnscored(follow.type === "bypass" ? "bypass" : "explained");
        view.close();
        return true;
      } else if (follow.type === "dispute" && !ungraded) {
        disputed = true;
        passed = true;
        score = 1;
      }
      if (follow.type === "cancel") {
        action = follow;
      }
    }
    const record: AttemptRecord = {
      timestamp: Date.now(),
      language: input.language ?? "",
      charCount: input.snippet.length,
      mode: question.kind === "multiple-choice" ? "multiple-choice" : "free-text",
      conceptTags: question.conceptTags,
      passed,
      outcome: disputed ? "disputed" : ungraded ? "ungraded" : passed ? "pass" : "fail",
      followups: 0,
      judgeConfigId: getJudgeConfigId(),
      score: ungraded ? undefined : score,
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
    const masteryAfter = ungraded ? undefined : await rememberCheck(context, record);
    const submitted = action.type === "submit" ? action : undefined;
    const answer = question.kind === "multiple-choice" ? question.options?.[submitted?.selectedIndex ?? -1] ?? ""
      : question.kind === "ordering" ? (submitted?.order ?? []).map((i) => question.items?.[i] ?? String(i)).join(" → ")
      : submitted?.answer ?? "";
    await logReview(context, {
      eventId: checkId,
      concepts: record.conceptTags,
      topic: input.topic,
      eventKind: input.recall ? "recall" : "check",
      source: record.source,
      mode: question.kind,
      shape: input.shape ?? "general",
      groupId,
      outcome: disputed ? "disputed" : ungraded ? "ungraded" : passed ? "pass" : "fail",
      score: ungraded ? undefined : score,
      passed: ungraded ? undefined : passed,
      followups: 0,
      masteryAfter,
      filePath: record.filePath,
      question: question.question,
      studentAnswer: answer,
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
      return false;
    }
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

const FALLBACK_MISS =
  "Not quite. Look at the part of the code the question asks about and describe what it does. The answer is not shown.";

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
  return hints.length > 0 ? hints.join(" ") : FALLBACK_MISS;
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
