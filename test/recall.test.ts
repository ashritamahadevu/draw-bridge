import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createRequire } from "node:module";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DashboardDatabase } from "../desktop/backend/database";
import { DashboardOutbox } from "../src/dashboard/outbox";
import type { RecallEvent } from "../src/dashboard/protocol";
import { clearQuestionCache } from "../src/llm";
import { describeSavedFiles, dueCards, getCards, getFileKnowledge, getGoalProgress, getMastery, rememberCheck, scheduleReview } from "../src/memory/remember";
import { deservesCard, labelOf, locate, targetFor } from "../src/memory/reviewTarget";
import { durableState } from "../src/memory/durableState";
import { CODE_OPENS, runSession } from "../src/quiz";
import { dueWords, questionList, sentencesOf } from "../src/quizText";
import { analyzeFile } from "../src/sizing/analyze";
import type { GeneratedQuestion, RecallCard, ReviewTarget } from "../src/types";
import { offerLoginRecall, resumePendingReview, startRecall } from "../src/walkthrough";
import { fakeContext, FREE_TEXT_QUESTION, judgeJson, MCQ_QUESTION } from "./network/harness";
import { answers, editorLog, executed, infoMessages, panels, resetStub, settings, Uri, warnMessages, workspace } from "./network/vscodeStub";

const DAY = 86_400_000;
const CAMERA = `import cv2


class Camera:
    def __init__(self, index=0):
        self.index = index
        self.cap = None

    def read(self):
        ok, frame = self.cap.read()
        if not ok:
            return None
        return cv2.flip(frame, 1) if self.mirror else frame


class FPSCounter:
    def __init__(self, window=30):
        self.times = []
        self.window = window


def main():
    camera = Camera()
    while True:
        frame = camera.read()
        if frame is None:
            break
`;

async function project(t: TestContext, name: string, files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-" + name + "-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  return { root, folder: { uri: Uri.folder(root), name, index: 0 } };
}

async function setUp(t: TestContext, files: Record<string, string> = { "src/camera.py": CAMERA }) {
  resetStub();
  clearQuestionCache();
  settings.set("comprehensionGuard.desktopSyncEnabled", false);
  settings.set("comprehensionGuard.provider", "ollama");
  settings.set("comprehensionGuard.checkPreset", "quick");
  const dummy = await project(t, "DummyCV", files);
  workspace.workspaceFolders = [dummy.folder];
  t.after(() => resetStub());
  return { ...dummy, context: fakeContext() };
}

async function targetsIn(root: string, file: string): Promise<Map<string, ReviewTarget>> {
  const full = path.join(root, file);
  const { units } = await analyzeFile(full, await fs.readFile(full, "utf8"));
  const targets = units.map((unit) => targetFor(unit, full)).filter((target): target is ReviewTarget => target !== undefined);
  return new Map(targets.map((target) => [labelOf(target), target]));
}

/** A card that came due an hour ago. */
async function dueCard(context: ReturnType<typeof fakeContext>, target: ReviewTarget, repetitions = 1): Promise<void> {
  const card: RecallCard = {
    concept: target.concept, topic: labelOf(target), target, ease: 2.5, intervalDays: 1, repetitions,
    dueAt: Date.now() - 3_600_000, stability: 1, difficulty: 7.5, lastReview: Date.now() - DAY,
  };
  await context.globalState.update("comprehensionGuard.recallCards", [...getCards(context as never), card]);
}

/** Answers every request for a question and keeps the prompts. */
function fakeModel(t: TestContext): string[] {
  const prompts: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    prompts.push(String(init?.body));
    const content = { ...MCQ_QUESTION, question: "Question " + prompts.length + "?" };
    return new Response(JSON.stringify({ message: { content: JSON.stringify(content) } }), { headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = real; });
  return prompts;
}

async function until(ready: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > 5000) throw new Error("Timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const started = new WeakSet<object>();

async function shown(count: number): Promise<(typeof panels)[number]> {
  await until(() => panels.length === 1, "the quiz");
  // The page says it is ready once. Saying it again would replay the last message.
  if (!started.has(panels[0])) {
    started.add(panels[0]);
    panels[0].fromWebview({ type: "ready" });
  }
  await until(() => panels[0].questions().length === count, "question " + count);
  return panels[0];
}

async function answerRight(count: number): Promise<void> {
  const panel = await shown(count);
  const passes = panel.feedback().filter((item) => item.passed === true).length;
  panel.fromWebview({ type: "submit", selectedIndex: 1 });
  await until(() => panel.feedback().filter((item) => item.passed === true).length > passes, "the pass");
  panel.fromWebview({ type: "next_question" });
}

const cardOf = (context: ReturnType<typeof fakeContext>, target: ReviewTarget) =>
  getCards(context as never).find((card) => card.target?.cardId === target.cardId);

test("functions that share a name get their own cards", async (t) => {
  const { root } = await setUp(t, { "src/camera.py": CAMERA, "src/hands.py": "def main():\n    run()\n" });
  const camera = await targetsIn(root, "src/camera.py");
  const hands = await targetsIn(root, "src/hands.py");
  assert.ok(camera.has("Camera.read"));
  assert.notEqual(camera.get("Camera.__init__")!.cardId, camera.get("FPSCounter.__init__")!.cardId);
  assert.notEqual(camera.get("main")!.cardId, hands.get("main")!.cardId);
  assert.equal(camera.get("Camera.read")!.filePath, "src/camera.py");
  assert.equal((await targetsIn(root, "src/camera.py")).get("main")!.cardId, camera.get("main")!.cardId);
});

/** VS Code's extension storage, including `restoreOlderCopy`, which undoes everything saved since `keepCopy`. */
function forgetfulState() {
  let value: Record<string, unknown> = {};
  let older = "{}";
  return {
    keepCopy: () => { older = JSON.stringify(value); },
    restoreOlderCopy: () => { value = JSON.parse(older) as Record<string, unknown>; },
    keys: () => Object.keys(value),
    get: (key: string, fallback?: unknown) => value[key] ?? fallback,
    update: async (key: string, next: unknown) => { value[key] = next; },
    setKeysForSync: () => undefined,
  };
}

test("saves that VS Code undoes are put back", async () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 60));
  const inner = forgetfulState();
  const state = durableState(inner as never, 10);
  await state.update("queue", [1]);
  inner.keepCopy();
  const attempts = ["first"];
  await state.update("attempts", attempts);
  attempts.push("changed by the caller later");
  await state.update("cards", ["read"]);
  inner.restoreOlderCopy();
  assert.equal(inner.get("cards"), undefined);
  assert.deepEqual(state.get("cards"), ["read"], "readers never see the gap");
  assert.ok(state.keys().includes("cards"));
  await pause();
  assert.deepEqual(inner.get("attempts"), ["first"]);
  assert.deepEqual(inner.get("cards"), ["read"]);

  // Once settled, another window's change is not undone.
  await inner.update("cards", ["read", "open"]);
  await pause();
  assert.deepEqual(state.get("cards"), ["read", "open"]);
  await state.update("cards", undefined);
  assert.equal(state.get("cards", "none"), "none");
});

test("two windows saving the same cards do not fight, and the newer save wins", async () => {
  const shared = forgetfulState();
  let writes = 0;
  const counted = { ...shared, update: async (key: string, value: unknown) => { writes += 1; await shared.update(key, value); } };
  const a = durableState(counted as never, 10);
  const b = durableState(counted as never, 10);
  await a.update("cards", ["A"]);
  await b.update("cards", ["A", "B"]);
  assert.deepEqual(a.get("cards"), ["A", "B"], "the first window reads the newer save at once");
  await a.update("cards", [...a.get<string[]>("cards", []), "A2"]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(shared.get("cards"), ["A", "B", "A2"]);
  assert.equal(writes, 3);
});

test("a save is put back even when VS Code returns to a copy from two saves ago", async () => {
  const inner = forgetfulState();
  const state = durableState(inner as never, 10);
  await inner.update("cards", ["old"]);
  inner.keepCopy();
  await state.update("cards", ["old", "one"]);
  await state.update("cards", ["old", "one", "two"]);
  inner.restoreOlderCopy();
  assert.deepEqual(state.get("cards"), ["old", "one", "two"]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(inner.get("cards"), ["old", "one", "two"]);
});

test("a file outside the open project gets no card", async (t) => {
  await setUp(t);
  const other = await project(t, "Other", { "a.py": "def main():\n    run()\n" });
  assert.equal((await targetsIn(other.root, "a.py")).size, 0);
  assert.equal(targetFor(undefined, "/x/a.py"), undefined);
});

test("tests and passed one-liners get no card, and a missed one-liner does", async (t) => {
  const { root, context } = await setUp(t);
  const read = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  assert.equal(deservesCard(read, true), true);
  assert.equal(deservesCard({ ...read, value: 0.3 }, true), false);
  assert.equal(deservesCard({ ...read, value: 0.3 }, false), true);
  for (const filePath of ["tests/test_camera.py", "src/camera.test.ts", "test/a.py", "src/__tests__/a.ts"]) {
    assert.equal(deservesCard({ ...read, filePath }, false), false, filePath);
  }
  assert.equal(deservesCard({ ...read, filePath: "src/contest.py" }, true), true);
  await scheduleReview(context as never, { ...read, value: 0.3 }, "remembered", 1);
  assert.equal(getCards(context as never).length, 0);
});

test("a check schedules its function once, and repeat passes that day do not stretch it", async (t) => {
  const { root, context } = await setUp(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  const record = {
    timestamp: Date.now(), language: "python", charCount: 1, mode: "multiple-choice" as const, conceptTags: ["io"],
    passed: true, followups: 0, judgeConfigId: "x", score: 1, target,
  };
  for (let i = 0; i < 3; i += 1) await rememberCheck(context as never, { ...record, timestamp: record.timestamp + i });
  assert.equal(getCards(context as never).length, 1);
  assert.equal(cardOf(context, target)!.intervalDays, 1);
  assert.equal(cardOf(context, target)!.repetitions, 1);
});

test("a passed file is core only when it is application code, and files saved before that are corrected", async (t) => {
  const { root, context } = await setUp(t, {
    "src/camera.py": CAMERA, "src/limits.py": "WIDTH = 640\n", "tests/test_camera.py": CAMERA, "README.md": "If it fails, retry while the camera is on.\n",
  });
  const pass = (file: string) => rememberCheck(context as never, {
    timestamp: 9, language: "python", charCount: 1, mode: "free-text", conceptTags: ["io"], passed: true, followups: 0,
    judgeConfigId: "x", score: 1, filePath: path.join(root, file),
  });
  const saved = () => Object.fromEntries(getFileKnowledge(context as never).map((row) => [path.relative(root, row.path).replace(/\\/g, "/"), row.core]));
  const right = { "src/camera.py": true, "src/limits.py": false, "tests/test_camera.py": false, "README.md": false, "src/unwritten.py": true };
  for (const file of Object.keys(right)) await pass(file);
  assert.deepEqual(saved(), right);

  const gone = { path: path.join(root, "src/deleted.py"), concepts: ["io"], passed: true, aiWritten: true, updatedAt: 9 };
  const elsewhere = { ...gone, path: __filename };
  const old = getFileKnowledge(context as never).filter((row) => !row.path.endsWith("unwritten.py")).map(({ core: _core, ...row }) => row);
  await context.globalState.update("comprehensionGuard.fileKnowledge", [...old, gone, elsewhere]);
  await describeSavedFiles(context as never);
  const rows = getFileKnowledge(context as never);
  assert.deepEqual(rows.map((row) => row.core), [true, false, false, false, undefined, undefined]);
  assert.ok(rows.every((row) => row.updatedAt === 9), "correcting a file is not a new check");
});

test("a corrected file reaches the dashboard as core", async (t) => {
  const { root, context } = await setUp(t);
  const box = path.join(root, "box");
  settings.set("comprehensionGuard.desktopSyncEnabled", true);
  const file = { path: path.join(root, "src/camera.py").replace(/\\/g, "/"), concepts: ["io"], passed: true, aiWritten: true, updatedAt: 9 };
  await context.globalState.update("comprehensionGuard.fileKnowledge", [file]);
  const sent: { type: string; path: string; core: boolean; updatedAt: number }[] = [];
  t.mock.method(DashboardOutbox.prototype, "enqueue", async (event: never) => { sent.push(event); });
  t.mock.method(DashboardOutbox.prototype, "flush", async () => undefined);
  await describeSavedFiles({ ...context, globalStorageUri: { fsPath: box } } as never);
  assert.deepEqual(sent.filter((event) => event.type === "file.updated").map(({ path: at, core, updatedAt }) => ({ at, core, updatedAt })), [{ at: "src/camera.py", core: true, updatedAt: 9 }]);
});

test("goals are counted per concept, and a check from before goals counts as a trace", async (t) => {
  const { context } = await setUp(t);
  const old = (concept: string, mastery: number) => ({ concept, mastery, elo: 1000, attempts: 3, lastSeen: 5 });
  await context.globalState.update("comprehensionGuard.conceptMastery", [old("io", 0.8), old("types", 0.4)]);
  assert.deepEqual(getGoalProgress(context as never), {
    io: { trace: { attempts: 3, passes: 1, lastSeen: 5 } },
    types: { trace: { attempts: 3, passes: 0, lastSeen: 5 } },
  });
  await rememberCheck(context as never, {
    timestamp: 9, language: "python", charCount: 1, mode: "free-text", conceptTags: ["io", "recursion"], concept: "error-handling",
    goal: "purpose", passed: true, followups: 0, judgeConfigId: "x", score: 0.65,
  });
  const after = getGoalProgress(context as never);
  const purpose = { attempts: 1, passes: 1, lastSeen: 9 };
  assert.deepEqual(after.io, { trace: { attempts: 3, passes: 1, lastSeen: 5 }, purpose });
  // Its first check was not a trace, so it must not be mistaken for an older row.
  assert.deepEqual(after.recursion, { purpose });
  assert.deepEqual(after["error-handling"], { purpose });
});

test("a function is found after it shifts, changes, or moves, and is gone after it is deleted", async (t) => {
  const { root } = await setUp(t);
  const file = path.join(root, "src/camera.py");
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  const find = async () => {
    const located = await locate(target);
    return located.kind === "found" ? [located.target.filePath, located.fact.startLine] : located.kind;
  };
  assert.deepEqual(await find(), ["src/camera.py", 9]);
  await fs.writeFile(file, "# one\n# two\n" + CAMERA);
  assert.deepEqual(await find(), ["src/camera.py", 11]);
  await fs.writeFile(file, CAMERA.replace("def read(self):", "def read(self, retries=2):"));
  assert.deepEqual(await find(), ["src/camera.py", 9]);
  await fs.rm(file);
  await fs.writeFile(path.join(root, "webcam.py"), CAMERA);
  assert.deepEqual(await find(), ["webcam.py", 9]);
  await fs.writeFile(path.join(root, "copy.py"), CAMERA);
  assert.equal(await find(), "unknown");
  await fs.rm(path.join(root, "copy.py"));
  await fs.writeFile(path.join(root, "webcam.py"), "def other():\n    pass\n");
  assert.equal(await find(), "gone");
});

test("a review opens the function first, asks about its code, and moves the schedule once", async (t) => {
  const { root, context } = await setUp(t);
  const prompts = fakeModel(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await dueCard(context, target);
  const review = startRecall(context as never, target.cardId);
  await answerRight(1);
  await answerRight(2);
  await review;
  assert.deepEqual(editorLog, ["show camera.py", "highlight 9-13", "panel", "clear"]);
  assert.ok(prompts[0].includes("cv2.flip(frame, 1)"));
  assert.ok(!prompts[0].includes("already asked"));
  assert.ok(prompts[1].includes("already asked") && prompts[1].includes("Question 1?"));
  assert.equal(panels[0].questions()[0].progressTotal, 2);
  const card = cardOf(context, target)!;
  assert.equal(card.repetitions, 2);
  assert.equal(card.intervalDays, 6);
  assert.equal(executed.length, 0);
});

test("a miss adds a follow-up, and closing after it still counts the miss", async (t) => {
  const { root, context } = await setUp(t);
  fakeModel(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await dueCard(context, target);
  const review = startRecall(context as never, target.cardId);
  const panel = await shown(1);
  panel.fromWebview({ type: "submit", selectedIndex: 0 });
  await until(() => panel.questions().length === 2, "the struck option");
  assert.equal(panel.questions()[1].progressTotal, 3);
  panel.dispose();
  await review;
  assert.equal(cardOf(context, target)!.repetitions, 0);
  assert.equal(cardOf(context, target)!.intervalDays, 1);
  assert.equal(editorLog.at(-1), "clear");
});

type Shown = { explained?: boolean; allowNextQuestion?: boolean; explanations?: object[] };

/** Waits for the screen that ends a review with a miss, and returns what it explains. */
async function missedList(panel: { feedback(): object[] }): Promise<object[] | undefined> {
  const last = () => panel.feedback().at(-1) as Shown | undefined;
  await until(() => last()?.explained === true, "the explanations");
  assert.equal(last()!.allowNextQuestion, false);
  assert.ok(panel.feedback().slice(0, -1).every((item) => (item as Shown).explanations?.length === 0), "explained too early");
  return last()!.explanations;
}

test("a follow-up that cannot be written still ends on the explanation, and a bypass skips it", async (t) => {
  for (const bypass of [false, true]) {
    const { root, context } = await setUp(t);
    const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
    await dueCard(context, target);
    let finish = (_next: null) => {};
    const done = runSession(context as never, {
      snippet: "def read(self): ...", language: "python", recall: true, questions: [ORDERING as GeneratedQuestion],
      review: { target, planned: 1, next: () => new Promise((resolve) => { finish = resolve; }), reveal: async () => ({ dispose() {} }) },
    });
    const panel = await shown(1);
    panel.fromWebview({ type: "submit", order: [1, 0, 2, 3] });
    await until(() => panel.feedback().length > 0, "the miss");
    panel.fromWebview({ type: "next_question" });
    await until(() => panel.toWebview.some((item) => (item as { type?: string }).type === "writing"), "the wait for a question");
    if (bypass) panel.fromWebview({ type: "bypass" });
    finish(null);
    if (!bypass) {
      assert.deepEqual(await missedList(panel), [{ question: "Order?", text: "x", number: 1, correct: ["a", "b", "c", "d"] }]);
      panel.fromWebview({ type: "next_question" });
    }
    await done;
    assert.equal(panel.feedback().some((item) => (item as Shown).explained), !bypass);
    assert.equal(cardOf(context, target)!.intervalDays, 1);
  }
});

test("asking for the explanation shows it, then the review goes on to the other questions", async (t) => {
  const { root, context } = await setUp(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  type Screen = { message?: string; detail?: string; passed?: boolean; explained?: boolean; allowNextQuestion?: boolean; explanations: { question: string }[] };
  const start = async (planned: number) => {
    panels.length = 0;
    await dueCard(context, target);
    let written = 1;
    const make = (number: number) => ({ ...MCQ_QUESTION, question: "Question " + number + "?" }) as GeneratedQuestion;
    const done = runSession(context as never, {
      snippet: "def read(self): ...", language: "python", recall: true, topic: "Camera.read", questions: [make(1)],
      review: { target, planned, next: async () => make(++written), reveal: async () => ({ dispose() {} }) },
    });
    const panel = await shown(1);
    const reply = async (message: object): Promise<Screen> => {
      const before = panel.feedback().length;
      panel.fromWebview(message);
      await until(() => panel.feedback().length > before, "feedback");
      return panel.feedback().at(-1) as Screen;
    };
    const next = async (count: number) => {
      panel.fromWebview({ type: "next_question" });
      const texts = () => new Set(panel.questions().map((item) => (item as { questionText?: string }).questionText));
      await until(() => texts().has("Question " + count + "?"), "question " + count);
    };
    return { panel, done, reply, next };
  };
  const asked = (screen: Screen) => screen.explanations.map((item) => item.question);
  const wrong = { type: "submit", selectedIndex: 0 };
  const right = { type: "submit", selectedIndex: 1 };

  // Missed, then explained: the rest are still asked, and the end does not repeat what was read.
  const missed = await start(2);
  await missed.reply(wrong);
  const shownNow = await missed.reply({ type: "explain" });
  assert.deepEqual([shownNow.message, shownNow.allowNextQuestion, asked(shownNow)], ["Here is the explanation", true, ["Question 1?"]]);
  await missed.next(2);
  assert.equal((await missed.reply(right)).passed, true);
  await missed.next(3);
  assert.equal((await missed.reply(right)).passed, true);
  const end = await missed.reply({ type: "next_question" });
  assert.deepEqual([end.message, end.detail, end.allowNextQuestion, asked(end)],
    ["Review done: 2 of 3 right", "You missed question 1. Camera.read is due again tomorrow.", false, []]);
  missed.panel.fromWebview({ type: "next_question" });
  await missed.done;
  assert.equal(missed.panel.disposed, true);
  assert.equal(cardOf(context, target)!.repetitions, 0);

  // Explained without an answer: later right answers do not make the function remembered.
  const unanswered = await start(2);
  await unanswered.reply({ type: "explain" });
  await unanswered.next(2);
  await unanswered.reply(right);
  assert.equal((await unanswered.reply({ type: "next_question" })).message, "Review done: 1 of 2 right");
  unanswered.panel.fromWebview({ type: "next_question" });
  await unanswered.done;
  assert.equal(cardOf(context, target)!.repetitions, 0);

  // The last question goes straight to the end, which explains it along with earlier misses.
  const last = await start(1);
  await last.reply(wrong);
  await last.next(2);
  assert.deepEqual(asked(await last.reply({ type: "explain" })), ["Question 1?", "Question 2?"]);
  last.panel.fromWebview({ type: "next_question" });
  await last.done;

  // Only explained: nothing was graded, so the card stays due.
  const only = await start(1);
  const before = cardOf(context, target);
  const only1 = await only.reply({ type: "explain" });
  assert.deepEqual([only1.detail, only1.allowNextQuestion, asked(only1)], ["You missed question 1.", false, ["Question 1?"]]);
  only.panel.fromWebview({ type: "next_question" });
  await only.done;
  assert.deepEqual(cardOf(context, target), before);

  // Closing on an explanation ends the review there, and the miss still counts.
  const closed = await start(2);
  await closed.reply(wrong);
  await closed.reply({ type: "explain" });
  closed.panel.dispose();
  await closed.done;
  assert.equal(cardOf(context, target)!.repetitions, 0);
  assert.equal(cardOf(context, target)!.intervalDays, 1);
});

/** Runs a one-question review on a card with a six-day gap. */
async function reviewWith(t: TestContext, question: object) {
  const { root, context } = await setUp(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await dueCard(context, target, 2);
  await context.globalState.update("comprehensionGuard.recallCards", getCards(context as never).map((card) => ({ ...card, intervalDays: 6 })));
  const done = runSession(context as never, {
    snippet: "def read(self): ...", language: "python", recall: true, questions: [question as GeneratedQuestion],
    review: { target, planned: 1, next: async () => null, reveal: async () => ({ dispose() {} }) },
  });
  const panel = await shown(1);
  const reply = async (message: object) => {
    const before = panel.feedback().length;
    panel.fromWebview(message);
    await until(() => panel.feedback().length > before, "feedback");
  };
  return { context, target, panel, reply, done };
}

const ORDERING = { kind: "ordering", question: "Order?", referenceAnswer: "x", criteria: [], conceptTags: ["io"], flagged: false, items: ["a", "b", "c", "d"], correctOrder: [0, 1, 2, 3] };

test("a miss put right on a retry shortens the gap, by less when the first try was close", async (t) => {
  const mcq = await reviewWith(t, MCQ_QUESTION);
  await mcq.reply({ type: "submit", selectedIndex: 0 });
  await mcq.reply({ type: "submit", selectedIndex: 1 });
  mcq.panel.fromWebview({ type: "next_question" });
  await mcq.done;
  assert.ok(mcq.panel.feedback().every((item) => !(item as Shown).explained), "a miss put right needs no explanation");
  assert.equal(cardOf(mcq.context, mcq.target)!.intervalDays, 3);

  const ordering = await reviewWith(t, ORDERING);
  await ordering.reply({ type: "submit", order: [1, 0, 2, 3] });
  await ordering.reply({ type: "submit", order: [0, 1, 2, 3] });
  ordering.panel.fromWebview({ type: "next_question" });
  await ordering.done;
  assert.equal(cardOf(ordering.context, ordering.target)!.intervalDays, 5);
});

test("a nearly right answer that is never fixed is a miss, and still earns partial mastery", async (t) => {
  const ordering = await reviewWith(t, ORDERING);
  await ordering.reply({ type: "submit", order: [1, 0, 2, 3] });
  ordering.panel.fromWebview({ type: "next_question" });
  assert.deepEqual(await missedList(ordering.panel), [{ question: "Order?", text: "x", number: 1, correct: ["a", "b", "c", "d"] }]);
  assert.equal(cardOf(ordering.context, ordering.target)!.intervalDays, 1, "scheduled before the explanations are closed");
  ordering.panel.dispose();
  await ordering.done;
  assert.equal(cardOf(ordering.context, ordering.target)!.intervalDays, 1);

  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const masteryAfter = async (verdicts: ("pass" | "fail")[]) => {
    globalThis.fetch = async () => new Response(JSON.stringify({ message: { content: JSON.stringify(judgeJson(verdicts)) } }), { headers: { "Content-Type": "application/json" } });
    const review = await reviewWith(t, FREE_TEXT_QUESTION);
    await review.reply({ type: "submit", answer: "It adds every item to a running total and returns that." });
    review.panel.fromWebview({ type: "next_question" });
    assert.equal((await missedList(review.panel))?.length, 1);
    review.panel.fromWebview({ type: "next_question" });
    await review.done;
    assert.equal(cardOf(review.context, review.target)!.intervalDays, 1);
    return getMastery(review.context as never).find((row) => row.concept === "control-flow")!.mastery;
  };
  assert.ok(await masteryAfter(["fail", "pass"]) > await masteryAfter(["fail", "fail"]));
});

test("a review that ends on a right answer still says which question was missed, and shows both answers", async (t) => {
  const { root, context } = await setUp(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await dueCard(context, target);
  const missed = { ...MCQ_QUESTION, referenceAnswer: "`total(items)` adds them. It returns `6`, e.g. one plus two plus three." };
  const done = runSession(context as never, {
    snippet: "def read(self): ...", language: "python", recall: true, topic: "Camera.read", questions: [missed as GeneratedQuestion],
    review: { target, planned: 1, next: async () => ORDERING as GeneratedQuestion, reveal: async () => ({ dispose() {} }) },
  });
  const panel = await shown(1);
  for (const selectedIndex of [0, 2]) {
    const before = panel.feedback().length;
    panel.fromWebview({ type: "submit", selectedIndex });
    await until(() => panel.feedback().length > before, "the miss");
  }
  panel.fromWebview({ type: "next_question" });
  await until(() => panel.questions().some((item) => (item as { questionText?: string }).questionText === "Order?"), "the second question");
  panel.fromWebview({ type: "submit", order: [0, 1, 2, 3] });
  await until(() => (panel.feedback().at(-1) as { passed?: boolean }).passed === true, "the right answer");
  panel.fromWebview({ type: "next_question" });
  assert.deepEqual(await missedList(panel), [{
    question: missed.question, number: 1, yours: "123", correct: ["6"],
    text: "`total(items)` adds them.\nIt returns `6`, e.g. one plus two plus three.",
  }]);
  const last = panel.feedback().at(-1) as { message?: string; detail?: string };
  assert.equal(last.message, "Review done: 1 of 2 right");
  assert.equal(last.detail, "You missed question 1. Camera.read is due again tomorrow.");
  panel.fromWebview({ type: "next_question" });
  await done;
});

test("result text splits on real sentence ends, and names questions and days in words", () => {
  assert.deepEqual(sentencesOf("Use `a. B` here. Then stop! `x` is 0.5 wide, i.e. Half. Done"), ["Use `a. B` here.", "Then stop!", "`x` is 0.5 wide, i.e. Half.", "Done"]);
  assert.deepEqual(sentencesOf("One line"), ["One line"]);
  assert.deepEqual(sentencesOf("One.\n\nTwo"), ["One.", "Two"]);
  assert.deepEqual([[2], [1, 3], [1, 2, 4]].map(questionList), ["question 2", "questions 1 and 3", "questions 1, 2 and 4"]);
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime();
  assert.deepEqual([at(30, 23), at(31, 1), at(36, 9)].map((due) => dueWords(due, at(30, 16))), ["today", "tomorrow", "in 6 days"]);
});

test("closing or bypassing before an answer leaves the schedule alone and clears the highlight", async (t) => {
  for (const leave of ["close", "bypass"] as const) {
    const { root, context } = await setUp(t);
    fakeModel(t);
    const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
    await dueCard(context, target);
    const before = cardOf(context, target);
    const review = startRecall(context as never, target.cardId);
    const panel = await shown(1);
    if (leave === "close") panel.dispose();
    else panel.fromWebview({ type: "bypass" });
    await review;
    assert.deepEqual(cardOf(context, target), before, leave);
    assert.equal(editorLog.at(-1), "clear", leave);
  }
});

const WHY = /WHY this snippet/;
const TRACE = /main behavior of THIS snippet/;

/** The student has already traced this concept, so the next review starts with its purpose. */
async function tracedBefore(context: ReturnType<typeof fakeContext>, target: ReviewTarget): Promise<void> {
  await context.globalState.update("comprehensionGuard.goalProgress", { [target.concept]: { trace: { attempts: 1, passes: 1, lastSeen: 1 } } });
}

test("a review changes goal between questions and shows the model how the function is used", async (t) => {
  const { root, context } = await setUp(t);
  const prompts = fakeModel(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await dueCard(context, target);
  const review = startRecall(context as never, target.cardId);
  await answerRight(1);
  await answerRight(2);
  await review;
  assert.match(prompts[0], TRACE);
  assert.match(prompts[1], WHY);
  assert.ok(prompts.every((prompt) => prompt.includes("Called by:") && prompt.includes("frame = camera.read()")));
  const saved = getGoalProgress(context as never)[target.concept];
  assert.equal(saved.trace?.passes, 1);
  assert.equal(saved.purpose?.passes, 1);
});

test("a missed open question is a slip when the trace after it is right, and forgotten when it is not", async (t) => {
  for (const traced of [true, false]) {
    const { root, context } = await setUp(t);
    const prompts = fakeModel(t);
    const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
    await tracedBefore(context, target);
    await dueCard(context, target, 2);
    await context.globalState.update("comprehensionGuard.recallCards", getCards(context as never).map((card) => ({ ...card, intervalDays: 6 })));
    const review = startRecall(context as never, target.cardId);
    const miss = async (questions: number) => {
      const panel = await shown(questions);
      const before = panel.feedback().length;
      panel.fromWebview({ type: "submit", selectedIndex: 0 });
      await until(() => panel.feedback().length > before, "the miss");
      panel.fromWebview({ type: "next_question" });
    };
    // A miss shows the same question again with that option struck out.
    await miss(1);
    if (traced) {
      await answerRight(3);
      await answerRight(4);
    } else {
      await miss(3);
    }
    const explained = await missedList(panels[0]);
    assert.deepEqual(explained?.map((item) => (item as { question: string }).question), traced ? ["Question 1?"] : ["Question 1?", "Question 2?"]);
    panels[0].fromWebview({ type: "next_question" });
    await review;
    assert.match(prompts[0], WHY);
    assert.match(prompts[1], TRACE);
    const card = cardOf(context, target)!;
    assert.equal(card.intervalDays, traced ? 3 : 1);
    assert.equal(card.repetitions > 0, traced);
  }
});

test("purpose and tradeoff questions keep the code closed until the first answer", async (t) => {
  const { root, context } = await setUp(t);
  fakeModel(t);
  assert.deepEqual(Object.entries(CODE_OPENS).filter(([, when]) => when === "after-answer").map(([goal]) => goal), ["purpose", "tradeoff"]);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await tracedBefore(context, target);
  await dueCard(context, target);
  const review = startRecall(context as never, target.cardId);
  const panel = await shown(1);
  assert.deepEqual(editorLog, ["panel"]);
  const notes = () => panel.questions().map((message) => (message as { note?: string }).note);
  assert.deepEqual(notes(), ["Camera.read in src/camera.py. Answer from memory. The code opens after you answer."]);
  await answerRight(1);
  assert.deepEqual(editorLog, ["panel", "show camera.py", "highlight 9-13"]);
  await answerRight(2);
  await review;
  assert.equal(notes().at(-1), "", "the code is open by then");
  assert.equal(editorLog.filter((line) => line.startsWith("show")).length, 1);
});

test("the startup prompt names the function and stays quiet in another project", async (t) => {
  const { root, context } = await setUp(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await dueCard(context, target);
  await offerLoginRecall(context as never);
  assert.deepEqual(infoMessages, ["Review Camera.read in camera.py? It is due based on your last check."]);
  infoMessages.length = 0;
  workspace.workspaceFolders = [(await project(t, "Other", { "a.py": "" })).folder];
  assert.equal(dueCards(context as never).length, 0);
  await offerLoginRecall(context as never);
  assert.deepEqual(infoMessages, []);
});

test("the startup prompt skips a deleted function, and cards with no function are never offered", async (t) => {
  const { root, context } = await setUp(t);
  const targets = await targetsIn(root, "src/camera.py");
  const read = targets.get("Camera.read")!;
  const legacy: RecallCard = { concept: "io", topic: "def close(self):", ease: 2.5, intervalDays: 1, repetitions: 1, dueAt: 1, stability: 1, difficulty: 7, lastReview: 1 };
  await context.globalState.update("comprehensionGuard.recallCards", [legacy]);
  await dueCard(context, { ...read, unit: "grab", signature: "def grab(self):", cardId: "b".repeat(32) });
  await dueCard(context, read);
  await offerLoginRecall(context as never);
  assert.equal(infoMessages.length, 1);
  assert.match(infoMessages[0], /Camera\.read/);
  assert.equal(getCards(context as never).find((card) => card.target?.unit === "grab")?.retired, true);
  assert.ok(getCards(context as never).some((card) => !card.target));
});

test("a review for a closed project offers to open it and resumes there", async (t) => {
  const { root, folder, context } = await setUp(t);
  fakeModel(t);
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await dueCard(context, target);
  workspace.workspaceFolders = [(await project(t, "Other", { "a.py": "" })).folder];
  answers.set("Camera.read is in DummyCV", "Open project");
  await startRecall(context as never, target.cardId);
  assert.equal(executed.length, 1);
  assert.equal(executed[0][0], "vscode.openFolder");
  assert.equal(String(executed[0][1]), target.projectUri);
  assert.equal(panels.length, 0);
  assert.equal(await resumePendingReview(context as never), false);
  workspace.workspaceFolders = [folder];
  const resumed = resumePendingReview(context as never);
  (await shown(1)).dispose();
  assert.equal(await resumed, true);
  assert.equal(await resumePendingReview(context as never), false);
  await context.globalState.update("comprehensionGuard.pendingReview", { cardId: target.cardId, at: Date.now() - 11 * 60_000 });
  assert.equal(await resumePendingReview(context as never), false);
  await startRecall(context as never, "c".repeat(32));
  assert.match(warnMessages.at(-1)!, /no saved review/);
});

test("the dashboard gets the function and its editor, never the local folder", async (t) => {
  const { root, context } = await setUp(t);
  settings.set("comprehensionGuard.desktopSyncEnabled", true);
  t.after(() => fs.rm(context.globalStorageUri.fsPath, { recursive: true, force: true }));
  const target = (await targetsIn(root, "src/camera.py")).get("Camera.read")!;
  await scheduleReview(context as never, target, "remembered", 1);
  const box = path.join(context.globalStorageUri.fsPath, "dashboard-outbox");
  const texts = await Promise.all((await fs.readdir(box)).filter((file) => file.endsWith(".json")).map((file) => fs.readFile(path.join(box, file), "utf8")));
  const saved = texts.find((text) => text.includes("recall.updated"))!;
  const event = JSON.parse(saved) as RecallEvent;
  assert.equal(event.cardId, target.cardId);
  assert.equal(event.filePath, "src/camera.py");
  assert.equal(event.project?.name, "DummyCV");
  assert.equal(event.editor, "vscode");
  assert.ok(!saved.includes(path.basename(root)));
  assert.ok(new DashboardOutbox(box));
});

function recallEvent(fields: Partial<RecallEvent>): RecallEvent {
  return {
    schemaVersion: 1, type: "recall.updated", eventId: "recall-" + (fields.cardId ?? "old"), installationId: "install", occurredAt: 1000,
    concept: "io", ease: 2.5, intervalDays: 1, repetitions: 1, dueAt: 2000, stability: 1, difficulty: 7, lastReview: 1000, ...fields,
  };
}

test("two functions on one concept both reach the dashboard, and a map file links to its own card", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-db-"));
  const database = new DashboardDatabase(path.join(root, "d.sqlite"));
  t.after(async () => { database.close(); await fs.rm(root, { recursive: true, force: true }); });
  const project = { id: "p1", name: "DummyCV" };
  const a = recallEvent({ cardId: "a".repeat(32), topic: "Camera.read", filePath: "src/camera.py", project, editor: "cursor" });
  const b = recallEvent({ cardId: "b".repeat(32), topic: "draw_hand", filePath: "src/hands.py", project, dueAt: 9000 });
  database.insert(a);
  database.insert(b);
  database.insert(recallEvent({ topic: "def close(self):" }));
  assert.deepEqual(database.recall().map((card) => card.topic), ["Camera.read", "draw_hand"]);
  assert.deepEqual(database.recall(5000).map((card) => card.topic), ["Camera.read"]);
  const file = (filePath: string) => ({
    schemaVersion: 1 as const, type: "file.updated" as const, eventId: filePath, installationId: "install", occurredAt: 1, path: filePath,
    concepts: ["io"], topic: "", passed: true, aiWritten: true, core: true, complexity: 1, centrality: 0, updatedAt: 1, project,
  });
  database.insert(file("src/camera.py"));
  database.insert(file("src/none.py"));
  const { files } = database.map(5000);
  assert.deepEqual(files.map((item) => item.review), [{ cardId: a.cardId, editor: "cursor" }, undefined]);
  database.insert({ ...a, retired: true });
  assert.deepEqual(database.recall().map((card) => card.topic), ["draw_hand"]);
  database.insert({ ...a, lastReview: 1500 });
  assert.equal(database.recall().length, 2);
});

test("a dashboard from before this change keeps every row", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-old-db-"));
  const file = path.join(root, "d.sqlite");
  const { DatabaseSync } = createRequire(__filename)("node:sqlite") as { DatabaseSync: new (file: string) => {
    exec(sql: string): void; close(): void;
    prepare(sql: string): { run(...args: unknown[]): void; all(): { card_id: string; event_json: string }[] };
  } };
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE recall_cards (installation_id TEXT NOT NULL, concept TEXT NOT NULL, due_at INTEGER NOT NULL,
    last_review INTEGER NOT NULL, event_json TEXT NOT NULL, PRIMARY KEY (installation_id, concept))`);
  for (const concept of ["io", "control-flow", "complexity"]) {
    old.prepare("INSERT INTO recall_cards VALUES (?, ?, ?, ?, ?)").run("install", concept, 1, 1, JSON.stringify(recallEvent({ concept })));
  }
  // A new extension can reach an old desktop app before it restarts.
  old.prepare("INSERT INTO recall_cards VALUES (?, ?, ?, ?, ?)").run("install", "routing", 1, 1, JSON.stringify(recallEvent({ concept: "routing", cardId: "a".repeat(32), topic: "Camera.read" })));
  old.close();
  // Opened twice: the second start must not migrate again.
  new DashboardDatabase(file).close();
  const database = new DashboardDatabase(file);
  database.insert(recallEvent({ cardId: "a".repeat(32), topic: "Camera.read" }));
  assert.deepEqual(database.recall().map((card) => card.topic), ["Camera.read"]);
  database.close();
  const check = new DatabaseSync(file);
  const rows = check.prepare("SELECT card_id, event_json FROM recall_cards").all();
  check.close();
  assert.deepEqual(rows.map((row) => row.card_id).sort(), ["a".repeat(32), "concept:complexity", "concept:control-flow", "concept:io"]);
  await fs.rm(root, { recursive: true, force: true });
});
