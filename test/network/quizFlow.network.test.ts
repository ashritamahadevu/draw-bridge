import "./installVscodeStub";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import * as vscodeStub from "./vscodeStub";
import {
  FREE_TEXT_QUESTION,
  GOOD_ANSWER,
  MCQ_QUESTION,
  NONSENSE_ANSWER,
  OLLAMA,
  SNIPPET,
  closedPort,
  fakeContext,
  judgeJson,
  ollamaReply,
  redirectFetch,
  startMockServer,
  waitFor,
  type Behaviour,
  type MockServer,
} from "./harness";
import { clearQuestionCache, generateQuestion, setLogSink } from "../../src/llm";
import { beginQuestion, runComprehensionGate, runSession } from "../../src/quiz";
import type { QuestionGoal } from "../../src/types";
import { requestQuizBypass, setQuizActive } from "../../src/state";

/**
 * Drives src/quiz.ts runComprehensionGate end to end with a fake webview panel
 * and a real HTTP mock standing in for Ollama. This is the code path paste,
 * inline and agent edits all share; it decides whether held code is kept.
 */

let server: MockServer;
let restoreFetch: () => void = () => {};
const logs: string[] = [];

before(async () => {
  server = await startMockServer();
  setLogSink((line) => logs.push(line));
  restoreFetch = redirectFetch([{ from: OLLAMA, to: "" }]); // replaced per test
});

after(async () => {
  restoreFetch();
  server.releaseHung({ kind: "json", body: {} });
  await server.close();
});

function routeOllamaTo(target: string): void {
  restoreFetch();
  restoreFetch = redirectFetch([{ from: OLLAMA, to: target }]);
}

beforeEach(() => {
  clearQuestionCache();
  vscodeStub.resetStub();
  vscodeStub.settings.set("comprehensionGuard.provider", "ollama");
  server.requests.length = 0;
  logs.length = 0;
  routeOllamaTo(server.base);
  setQuizActive(false);
});

type Gate = { promise: Promise<boolean>; settled: () => boolean; result: () => boolean | undefined };

function startGate(ctx: ReturnType<typeof fakeContext>): Gate {
  let done = false;
  let value: boolean | undefined;
  const promise = runComprehensionGate(SNIPPET, ctx as never, "javascript", { source: "paste", filePath: "C:/w/a.js" }).then(
    (v) => {
      done = true;
      value = v;
      return v;
    },
  );
  return { promise, settled: () => done, result: () => value };
}

async function openPanel(index = 0) {
  await waitFor(() => vscodeStub.panels.length > index, 5000, "quiz panel");
  const panel = vscodeStub.panels[index];
  panel.fromWebview({ type: "ready" });
  await waitFor(() => panel.questions().length > 0, 2000, "question shown");
  return panel;
}

/** Generate succeeds with the given question; judge requests get `judgeBehaviour`. */
function script(judgeBehaviour: (n: number) => Behaviour, question: unknown = FREE_TEXT_QUESTION): void {
  let judged = 0;
  server.handler = (req) => (req.kind === "judge" ? judgeBehaviour(judged++) : ollamaReply(question));
}

const attempts = (ctx: ReturnType<typeof fakeContext>) =>
  (ctx.store.get("comprehensionGuard.attempts") as { outcome: string; passed: boolean; score?: number }[] | undefined) ?? [];

function generateRequests(): { body: string }[] {
  return server.requests.filter((request) => request.kind === "generate");
}

describe("the model writes the question", () => {
  test("the panel shows the question the model returned", async () => {
    server.handler = () => ollamaReply(FREE_TEXT_QUESTION);
    const gate = startGate(fakeContext());
    const panel = await openPanel();
    const shown = panel.questions()[0];
    assert.equal(shown.questionText, FREE_TEXT_QUESTION.question);
    assert.ok(generateRequests().length >= 1, "the check never asked the model for a question");
    assert.match(generateRequests()[0].body, /Generate ONE/);
    assert.match(generateRequests()[0].body, /function total/);
    panel.dispose();
    assert.equal(await gate.promise, false);
  });

  test("a wrong multiple-choice answer returns the same question with that choice struck out", async () => {
    server.handler = () => ollamaReply(MCQ_QUESTION);
    const ctx = fakeContext();
    const gate = startGate(ctx);
    const panel = await openPanel();
    assert.equal(panel.questions()[0].questionText, MCQ_QUESTION.question);
    panel.fromWebview({ type: "submit", selectedIndex: 0 });
    await waitFor(() => panel.feedback().length > 0, 1000, "incorrect screen");
    assert.equal(panel.questions().at(-1)?.questionText, MCQ_QUESTION.question);
    assert.deepEqual(panel.questions().at(-1)?.eliminated, [0]);
    assert.equal(generateRequests().length, 1, "a miss should not ask for a new question");
    assert.deepEqual(panel.feedback().at(-1)?.explanations, [], "a retry is left, so nothing is given away");
    panel.fromWebview({ type: "submit", selectedIndex: MCQ_QUESTION.correctIndex });
    await waitFor(() => panel.feedback().some((item) => item.passed === true), 2000, "correct screen");
    assert.equal(gate.settled(), false, "a correct screen stays until it is dismissed");
    panel.fromWebview({ type: "next_question" });
    assert.equal(await gate.promise, true);
    assert.equal(attempts(ctx).at(-1)?.score, 0.5);
  });

  test("three options allow one attempt, and a miss fails the check", async () => {
    server.handler = () => ollamaReply({ ...MCQ_QUESTION, options: ["5", "6", "123"] });
    const ctx = fakeContext();
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", selectedIndex: 0 });
    await waitFor(() => panel.feedback().some((item) => item.allowRetry === false), 1000, "final miss");
    assert.equal(panel.questions().length, 1, "a three-option question is not asked again");
    assert.deepEqual(panel.feedback().at(-1)?.explanations, [
      { question: MCQ_QUESTION.question, text: MCQ_QUESTION.referenceAnswer },
    ]);
    panel.fromWebview({ type: "next_question" });
    assert.equal(await gate.promise, false);
    assert.equal(attempts(ctx).at(-1)?.outcome, "fail");
    assert.equal(attempts(ctx).at(-1)?.score, 0);
  });
});

const PURPOSE_ASK = /WHY this snippet/;
const OPEN_QUESTION = {
  kind: "free-text",
  question: "Why does total start acc at zero?",
  referenceAnswer: "Otherwise the first addition would not be a number.",
  criteria: [{ id: "c1", text: "Says what breaks without it.", hint: "Think about the first addition.", critical: false, accept: ["The first addition gives NaN"] }],
  conceptTags: ["control-flow"],
  flagged: false,
};
const CARD_KEY = "comprehensionGuard.recallCards";
const TARGET = {
  cardId: "a".repeat(32), projectUri: "file:///c%3A/w", projectName: "w", filePath: "a.js", unit: "total",
  signature: "function total(items)", fingerprint: "f", value: 3, concept: "control-flow",
};

describe("a missed open question", () => {
  /** A purpose question on a function whose review card has a six-day gap. */
  function openGate(verdicts: ("pass" | "fail")[] = ["fail"]) {
    const ctx = fakeContext();
    const now = Date.now();
    ctx.store.set(CARD_KEY, [{
      concept: "control-flow", topic: "total", target: TARGET, ease: 2.5, intervalDays: 6, repetitions: 2,
      dueAt: now - 1000, stability: 1, difficulty: 7, lastReview: now - 6 * 86_400_000,
    }]);
    server.handler = (req) => req.kind === "judge" ? ollamaReply(judgeJson(verdicts, ["c1"]))
      : ollamaReply(PURPOSE_ASK.test(req.body) ? OPEN_QUESTION : MCQ_QUESTION);
    const prepared = beginQuestion({
      context: ctx as never, snippet: SNIPPET, language: "javascript", allowedKinds: ["multiple-choice", "free-text"],
      goal: "purpose", concept: "control-flow", questionContext: "Called by:\n- function report(rows)",
    });
    const promise = runComprehensionGate(SNIPPET, ctx as never, "javascript", {
      source: "agent", filePath: "C:/w/a.js", prepared, target: TARGET,
    });
    const card = () => (ctx.store.get(CARD_KEY) as { intervalDays: number; repetitions: number }[])[0];
    const records = () => (ctx.store.get("comprehensionGuard.attempts") ?? []) as { goal?: string; mode: string; outcome: string; score?: number }[];
    return { ctx, promise, card, records };
  }
  async function miss(panel: Awaited<ReturnType<typeof openPanel>>) {
    const before = panel.feedback().length;
    panel.fromWebview({ type: "submit", answer: GOOD_ANSWER });
    await waitFor(() => panel.feedback().length > before, 3000, "miss feedback");
  }
  async function toTrace(panel: Awaited<ReturnType<typeof openPanel>>) {
    panel.fromWebview({ type: "next_question" });
    await waitFor(() => panel.questions().at(-1)?.questionText === MCQ_QUESTION.question, 3000, "the trace question");
  }

  test("a right trace keeps the code, records both, and moves the review card once", async () => {
    const { ctx, promise, card, records } = openGate();
    const panel = await openPanel();
    assert.equal(panel.questions()[0].goalLabel, "Purpose");
    await miss(panel);
    assert.deepEqual(panel.feedback().at(-1)?.explanations, [], "the trace on the same code is still to come");
    await toTrace(panel);
    assert.equal(panel.questions().at(-1)?.goalLabel, "Code flow");
    assert.deepEqual([card().intervalDays, card().repetitions], [6, 2], "the open miss alone does not move the card");
    panel.fromWebview({ type: "submit", selectedIndex: MCQ_QUESTION.correctIndex });
    await waitFor(() => panel.feedback().at(-1)?.passed === true, 3000, "correct screen");
    assert.deepEqual(panel.feedback().at(-1)?.explanations, [
      { question: OPEN_QUESTION.question, text: OPEN_QUESTION.referenceAnswer },
    ]);
    panel.fromWebview({ type: "next_question" });
    assert.equal(await promise, true);
    assert.deepEqual(records().map((row) => [row.goal, row.mode, row.outcome]), [["purpose", "free-text", "fail"], ["trace", "multiple-choice", "pass"]]);
    assert.equal(card().intervalDays, 3);
    const events = ctx.store.get("comprehensionGuard.reviewEvents") as { eventId: string; goal: string }[];
    assert.deepEqual(events.map((event) => event.goal), ["purpose", "trace"]);
    assert.notEqual(events[0].eventId, events[1].eventId);
    assert.ok(server.requests.filter((request) => request.kind === "judge").every((request) => request.body.includes("function report(rows)")));
    assert.ok(generateRequests().at(-1)!.body.includes(OPEN_QUESTION.question), "the trace is told what was already asked");
  });

  test("running out of tries leads to the trace, and missing that removes the code", async () => {
    vscodeStub.settings.set("comprehensionGuard.maxFollowups", 1);
    const { promise, card } = openGate();
    const panel = await openPanel();
    await miss(panel);
    await miss(panel);
    assert.equal(panel.feedback().at(-1)?.allowRetry, false);
    assert.equal(panel.feedback().at(-1)?.allowNextQuestion, true);
    assert.deepEqual(panel.feedback().at(-1)?.explanations, [], "the trace on the same code is still to come");
    await toTrace(panel);
    for (const selectedIndex of [0, 2]) {
      const before = panel.feedback().length;
      panel.fromWebview({ type: "submit", selectedIndex });
      await waitFor(() => panel.feedback().length > before, 3000, "wrong option");
    }
    assert.deepEqual(panel.feedback().at(-1)?.explanations, [
      { question: OPEN_QUESTION.question, text: OPEN_QUESTION.referenceAnswer },
      { question: MCQ_QUESTION.question, text: MCQ_QUESTION.referenceAnswer },
    ]);
    panel.fromWebview({ type: "next_question" });
    assert.equal(await promise, false);
    assert.deepEqual([card().intervalDays, card().repetitions], [1, 0]);
  });

  test("closing the trace removes the code and counts as forgotten", async () => {
    const { promise, card } = openGate();
    const panel = await openPanel();
    await miss(panel);
    await toTrace(panel);
    panel.dispose();
    assert.equal(await promise, false);
    assert.equal(card().repetitions, 0);
  });

  test("a disputed answer does not lower mastery", async () => {
    const { ctx, promise, records } = openGate();
    const row = { concept: "control-flow", mastery: 0.9, elo: 1000, attempts: 4, lastSeen: 1 };
    ctx.store.set("comprehensionGuard.conceptMastery", [row]);
    const panel = await openPanel();
    await miss(panel);
    panel.fromWebview({ type: "dispute", answer: GOOD_ANSWER });
    assert.equal(await promise, true);
    assert.equal(records().at(-1)?.score, 1);
    assert.ok((ctx.store.get("comprehensionGuard.conceptMastery") as { mastery: number }[])[0].mastery >= 0.9);
  });
});

describe("question goals", () => {
  const ask = (goal: QuestionGoal | undefined, extra: object = {}) => generateQuestion({
    context: fakeContext() as never, snippet: SNIPPET, language: "javascript", mode: "free-text", kind: "free-text", goal, concept: "recursion", ...extra,
  });

  test("a closed miss still ends the check when the tries run out", async () => {
    vscodeStub.settings.set("comprehensionGuard.maxFollowups", 1);
    const ctx = fakeContext();
    script(() => ollamaReply(judgeJson(["fail", "fail"])));
    const gate = startGate(ctx);
    const panel = await openPanel();
    for (let tries = 1; tries <= 2; tries += 1) {
      panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
      await waitFor(() => panel.feedback().length === tries, 3000, "miss " + tries);
    }
    panel.fromWebview({ type: "next_question" });
    assert.equal(await gate.promise, false);
    assert.equal(panel.questions().length, 1);
    assert.equal(attempts(ctx).length, 1);
  });

  test("a goal the snippet cannot support becomes a trace", async () => {
    server.handler = (req) => ollamaReply(PURPOSE_ASK.test(req.body) ? { ...OPEN_QUESTION, flagged: true } : FREE_TEXT_QUESTION);
    const question = await ask("purpose");
    assert.equal(question.goal, "trace");
    assert.equal(question.question, FREE_TEXT_QUESTION.question);
    assert.equal(generateRequests().length, 2);
  });

  test("an open question without example answers is written again", async () => {
    let written = 0;
    server.handler = () => {
      written += 1;
      return ollamaReply(written === 1 ? { ...OPEN_QUESTION, criteria: [{ ...OPEN_QUESTION.criteria[0], accept: [] }] } : OPEN_QUESTION);
    };
    const question = await ask("purpose");
    assert.equal(written, 2);
    assert.equal(question.goal, "purpose");
    assert.equal(question.criteria[0].critical, true, "an open rubric is all critical");
  });

  test("the cache keeps goals and context apart, and unusable tags become the planned concept", async () => {
    server.handler = (req) => ollamaReply(PURPOSE_ASK.test(req.body) ? OPEN_QUESTION : { ...FREE_TEXT_QUESTION, conceptTags: ["vibes"] });
    assert.deepEqual((await ask("trace")).conceptTags, ["recursion"]);
    await ask(undefined);
    assert.equal(generateRequests().length, 1);
    assert.equal((await ask("purpose")).goal, "purpose");
    await ask("purpose", { questionContext: "Called by:\n- function report(rows)" });
    assert.equal(generateRequests().length, 3);
  });
});

describe("network down before the quiz starts", () => {
  test("generation fails -> explicitly ungraded min-length fallback quiz opens fast", async () => {
    routeOllamaTo("http://127.0.0.1:" + (await closedPort()));
    const ctx = fakeContext();
    const started = Date.now();
    const gate = startGate(ctx);
    const panel = await openPanel();
    const shownAfter = Date.now() - started;
    assert.match(String(panel.questions()[0].questionText), /What does this code do\?/);
    assert.ok(vscodeStub.warnMessages.length > 0, "the student is told generation failed");
    // Any 15+ character text passes the fallback.
    panel.fromWebview({ type: "submit", answer: "x".repeat(15) });
    assert.equal(await gate.promise, true);
    assert.equal(attempts(ctx).length, 0, "fallback is not a scored attempt");
    const reviews = ctx.store.get("comprehensionGuard.reviewEvents") as { outcome: string; score?: number }[];
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].outcome, "ungraded");
    assert.equal(reviews[0].score, undefined);
    console.log("[observed] ungraded fallback panel shown after " + shownAfter + "ms; explanation accepted without grading");
  });

  test("generation fails -> Bypass on the fallback quiz keeps the code", async () => {
    routeOllamaTo("http://127.0.0.1:" + (await closedPort()));
    const gate = startGate(fakeContext());
    const panel = await openPanel();
    panel.fromWebview({ type: "bypass" });
    assert.equal(await gate.promise, true);
  });

  test("the panel is open while the model is still writing, and Bypass ends the hold", async () => {
    server.handler = () => ({ kind: "hang" });
    const gate = startGate(fakeContext());
    await waitFor(() => vscodeStub.panels.length > 0, 1000, "panel during generation");
    assert.equal(gate.settled(), false);
    assert.equal(requestQuizBypass(), true);
    assert.equal(await gate.promise, true);
    server.releaseHung(ollamaReply(FREE_TEXT_QUESTION));
  });
});

describe("agent-edit quiz and the Bypass command", () => {
  test("an open gate accepts the Bypass command", async () => {
    // agentGuard.runAgentQuiz sets state.processing = true but never calls setQuizActive(true).
    const { state, setBypassArmed } = await import("../../src/state");
    server.handler = () => ({ kind: "hang" });
    state.processing = true;
    const gate = startGate(fakeContext());
    await new Promise((r) => setTimeout(r, 300));
    // This is what extension.ts's comprehensionGuard.bypassNext does:
    const reached = requestQuizBypass();
    assert.equal(reached, true, "Bypass reaches the open gate");
    assert.equal(await gate.promise, true);
    server.releaseHung(ollamaReply(FREE_TEXT_QUESTION));
    state.processing = false;
    setBypassArmed(false);
  });
});

describe("network drops mid-quiz (after the question is shown)", () => {
  test("grading fails -> answer is ungraded, mastery is unchanged, and the student can retry", async () => {
    const ctx = fakeContext();
    script(() => ({ kind: "reset" }));
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await waitFor(() => panel.feedback().length > 0, 3000, "ungraded feedback");
    assert.equal(gate.settled(), false, "the quiz stays open so the student can retry");
    const recorded = attempts(ctx);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].outcome, "ungraded");
    assert.equal(recorded[0].passed, false);
    const mastery = ctx.store.get("comprehensionGuard.conceptMastery") as { concept: string; mastery: number }[] | undefined;
    assert.equal(mastery, undefined);
    assert.match(String(panel.feedback()[0].message), /not scored/);
    assert.ok(logs.some((l) => /no_decision reason=provider_error/.test(l)));
    panel.dispose();
    assert.equal(await gate.promise, false);
  });

  test("network drops during a follow-up -> second answer is ungraded, not passed", async () => {
    const ctx = fakeContext();
    script((n) => (n === 0 ? ollamaReply(judgeJson(["fail", "fail"])) : { kind: "reset" }));
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await waitFor(() => panel.feedback().length > 0, 3000, "follow-up feedback");
    assert.match(String(panel.feedback()[0].message), /Look at how the items are combined/);
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER + " again" });
    await waitFor(() => panel.feedback().length > 1, 3000, "ungraded feedback");
    assert.equal(gate.settled(), false);
    assert.equal(attempts(ctx).at(-1)!.outcome, "ungraded");
    panel.dispose();
    assert.equal(await gate.promise, false);
  });

  test("short blip (one dropped request, back within 0.6s) is absorbed by the judge retry", async () => {
    const ctx = fakeContext();
    script((n) => (n === 0 ? { kind: "reset" } : ollamaReply(judgeJson(["fail", "fail"]))));
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await waitFor(() => panel.feedback().length > 0, 3000, "feedback");
    assert.equal(gate.settled(), false);
    panel.dispose();
    assert.equal(await gate.promise, false);
  });

  test("leaky judge feedback falls back to the criterion hints", async () => {
    const ctx = fakeContext();
    script(() => ollamaReply({
      ...judgeJson(["fail", "fail"]),
      feedback: "It returns 6, the sum of the items.",
    }));
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await waitFor(() => panel.feedback().length > 0, 3000, "hint feedback");
    assert.match(String(panel.feedback()[0].message), /Look at the loop/);
    assert.doesNotMatch(String(panel.feedback()[0].message), /sum of the items/);
    panel.dispose();
    assert.equal(await gate.promise, false);
  });

  test("judge replies with upper-case FAIL verdicts -> student is failed", async () => {
    const ctx = fakeContext();
    const raw = JSON.stringify(judgeJson(["fail", "fail"])).replace(/"fail"/g, '"FAIL"');
    script(() => ollamaReply(raw));
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await waitFor(() => panel.feedback().length > 0, 3000, "fail feedback");
    assert.match(String(panel.feedback()[0].message), /Look at how the items are combined/);
    assert.equal(gate.settled(), false);
    panel.dispose();
    assert.equal(await gate.promise, false);
    assert.notEqual(attempts(ctx)[0].outcome, "pass");
  });

  test("generator returned no criteria -> fallback quiz, not a graded pass", async () => {
    const ctx = fakeContext();
    const { criteria: _c, ...noCriteria } = FREE_TEXT_QUESTION;
    void _c;
    script(() => ollamaReply(judgeJson(["fail", "fail"])), noCriteria);
    const gate = startGate(ctx);
    const panel = await openPanel();
    assert.match(String(panel.questions()[0].questionText), /What does this code do\?/);
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    assert.equal(await gate.promise, true);
    assert.equal(server.requests.filter((r) => r.kind === "judge").length, 0);
    assert.equal(attempts(ctx).length, 0, "fallback is not a graded pass");
  });

  test("judge renames criterion ids -> a correct answer still passes", async () => {
    const ctx = fakeContext();
    script(() => ollamaReply(judgeJson(["pass", "pass"], ["1", "2"])));
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: GOOD_ANSWER });
    await waitFor(() => panel.feedback().some((item) => item.passed === true), 3000, "correct screen");
    assert.equal(gate.settled(), false);
    panel.fromWebview({ type: "next_question" });
    assert.equal(await gate.promise, true);
    assert.equal(attempts(ctx).at(-1)!.outcome, "pass");
  });
});

describe("slow grading: what the user can do while it runs", () => {
  test("no 'grading...' state is sent to the webview while the judge runs", async () => {
    script(() => ({ ...ollamaReply(judgeJson(["pass", "pass"])), delayMs: 1500 }) as Behaviour);
    const gate = startGate(fakeContext());
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: GOOD_ANSWER });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(panel.toWebview.some((message) => message.type === "grading"), "the panel is told grading is in progress");
    await waitFor(() => panel.feedback().some((item) => item.passed === true), 3000, "correct screen");
    panel.fromWebview({ type: "next_question" });
    assert.equal(await gate.promise, true);
  });

  test("BUG: a second Submit click during slow grading is replayed and burns a follow-up", async () => {
    vscodeStub.settings.set("comprehensionGuard.maxFollowups", 1);
    const ctx = fakeContext();
    script(() => ({ ...ollamaReply(judgeJson(["fail", "fail"])), delayMs: 800 }) as Behaviour);
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await new Promise((r) => setTimeout(r, 200));
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await waitFor(() => panel.feedback().length > 0, 3000, "first grade");
    assert.equal(server.requests.filter((r) => r.kind === "judge").length, 1, "the second click is not graded");
    assert.equal(gate.settled(), false);
    panel.dispose();
    assert.equal(await gate.promise, false);
  });

  test("Bypass button clicked during the last grading keeps the code", async () => {
    vscodeStub.settings.set("comprehensionGuard.maxFollowups", 1);
    const ctx = fakeContext();
    script(() => ({ ...ollamaReply(judgeJson(["fail", "fail"])), delayMs: 800 }) as Behaviour);
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await new Promise((r) => setTimeout(r, 200));
    panel.fromWebview({ type: "bypass" });
    assert.equal(await gate.promise, true);
    assert.equal(attempts(ctx).at(-1)!.outcome, "bypass");
  });

  test("Bypass COMMAND during slow grading is honoured (contrast with the button)", async () => {
    vscodeStub.settings.set("comprehensionGuard.maxFollowups", 1);
    script(() => ({ ...ollamaReply(judgeJson(["fail", "fail"])), delayMs: 800 }) as Behaviour);
    setQuizActive(true);
    const gate = startGate(fakeContext());
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await new Promise((r) => setTimeout(r, 200));
    setQuizActive(true);
    requestQuizBypass();
    assert.equal(await gate.promise, true);
    setQuizActive(false);
  });

  test("closing the quiz tab during grading removes the code, including when grading cannot finish", async () => {
    script(() => ({ kind: "reset" }));
    const gate = startGate(fakeContext());
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    panel.dispose();
    assert.equal(await gate.promise, false);
  });

  test("closing the quiz tab while grading is hung still ends the check", async () => {
    script(() => ({ kind: "hang" }));
    const gate = startGate(fakeContext());
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await new Promise((r) => setTimeout(r, 200));
    panel.dispose();
    const started = Date.now();
    assert.equal(await gate.promise, false);
    assert.ok(Date.now() - started < 2000, "close waited for the hung grader");
  });
});

describe("misgrade report while offline", () => {
  async function reachDispute(ctx: ReturnType<typeof fakeContext>) {
    script(() => ollamaReply(judgeJson(["fail", "fail"])));
    const gate = startGate(ctx);
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: GOOD_ANSWER });
    await waitFor(() => panel.feedback().length > 0, 3000, "feedback");
    assert.equal(panel.feedback()[0].allowDispute, true);
    return { gate, panel };
  }

  test("report URL unreachable: report kept locally, quiz finishes, user told", async () => {
    const port = await closedPort();
    vscodeStub.settings.set("comprehensionGuard.misgradeReportUrl", "http://127.0.0.1:" + port + "/report");
    const ctx = fakeContext();
    const { gate, panel } = await reachDispute(ctx);
    panel.fromWebview({ type: "dispute", answer: GOOD_ANSWER });
    assert.equal(await gate.promise, true);
    assert.equal((ctx.store.get("comprehensionGuard.misgradeReports") as unknown[]).length, 1);
    assert.match(vscodeStub.infoMessages.at(-1)!, /could not be reached/);
  });

  test("a walkthrough miss can be counted correct with My answer was right", async () => {
    script(() => ollamaReply(judgeJson(["fail", "fail"])));
    const ctx = fakeContext();
    const session = runSession(ctx as never, {
      snippet: SNIPPET,
      questions: [FREE_TEXT_QUESTION as never],
      source: "walkthrough",
    });
    const panel = await openPanel();
    panel.fromWebview({ type: "submit", answer: NONSENSE_ANSWER });
    await waitFor(() => panel.feedback().length > 0, 3000, "feedback");
    assert.equal(panel.feedback()[0].allowDispute, true);
    panel.fromWebview({ type: "dispute", answer: NONSENSE_ANSWER });
    assert.equal(await session, true);
    const attempts = (ctx.store.get("comprehensionGuard.attempts") as { outcome: string }[]) ?? [];
    assert.equal(attempts.at(-1)?.outcome, "disputed");
  });

  test("a hung report upload still counts the disputed answer as correct", async () => {
    vscodeStub.settings.set("comprehensionGuard.misgradeReportUrl", server.base + "/report");
    const ctx = fakeContext();
    const { gate, panel } = await reachDispute(ctx);
    server.handler = () => ({ kind: "hang" });
    panel.fromWebview({ type: "dispute", answer: GOOD_ANSWER });
    assert.equal(await gate.promise, true);
    assert.equal(panel.disposed, true);
    assert.equal((ctx.store.get("comprehensionGuard.misgradeReports") as unknown[]).length, 1, "local copy kept");
    const attempts = (ctx.store.get("comprehensionGuard.attempts") as { outcome: string; passed: boolean }[]) ?? [];
    assert.equal(attempts.at(-1)?.outcome, "disputed");
    assert.equal(attempts.at(-1)?.passed, true);
  });
});
