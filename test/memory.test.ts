import assert from "node:assert/strict";
import test from "node:test";
import { discountJudgeScore, graderErrors, masteryAfterCheck, nextElo, nextMastery, DEFAULT_BKT, MCQ_GUESS } from "../src/memory/bkt";
import { advanceCard, isDue, newCard, retrievability, reviewCard } from "../src/memory/scheduler";
import { asksAnother, plannedQuestions, questionCredit, reviewOutcome, totalQuestions, type ReviewResult } from "../src/memory/reviewBudget";
import { chunkSource, extractSymbols } from "../src/memory/symbols";
import { plantFallbackBug, sameCode } from "../src/debugCode";
import { gradeOrdering } from "../src/decision";
import { buildProjectMap } from "../src/memory/projectMap";
import { fileUnderstanding } from "../src/memory/understanding";
import { cosine, embed } from "../src/memory/vectors";
import type { GeneratedQuestion } from "../src/types";

test("a correct answer raises BKT mastery and a later miss does not wipe it", () => {
  let mastery = DEFAULT_BKT.prior;
  mastery = nextMastery(mastery, 1, { ...DEFAULT_BKT, guess: MCQ_GUESS });
  const afterCorrect = mastery;
  assert.ok(afterCorrect > DEFAULT_BKT.prior);
  mastery = nextMastery(mastery, 1, { ...DEFAULT_BKT, guess: MCQ_GUESS });
  mastery = nextMastery(mastery, 1, { ...DEFAULT_BKT, guess: MCQ_GUESS });
  const high = mastery;
  const afterSlip = nextMastery(high, 0, { ...DEFAULT_BKT, guess: MCQ_GUESS });
  assert.ok(afterSlip < high);
  assert.ok(afterSlip > afterCorrect);
});

test("a graded pass never lowers mastery, and an uncertain grade moves it less", () => {
  const scoreFor = (goal: "trace" | "purpose" | "tradeoff", passed: boolean) => {
    const { falseFail, falsePass } = graderErrors(goal);
    return discountJudgeScore(passed, falseFail, falsePass);
  };
  const after = (prior: number, goal: "trace" | "purpose" | "tradeoff", passed: boolean) =>
    masteryAfterCheck(prior, scoreFor(goal, passed), { passed, multipleChoice: false });
  for (const goal of ["trace", "purpose", "tradeoff"] as const) {
    assert.ok(scoreFor(goal, true) >= 0.6, goal);
    for (const prior of [0.2, 0.5, 0.8, 0.9, 0.99]) {
      assert.ok(after(prior, goal, true) >= prior, goal + " pass at " + prior);
    }
    assert.ok(after(0.8, goal, false) < 0.8, goal);
  }
  assert.ok(after(0.3, "tradeoff", true) < after(0.3, "trace", true));
  assert.ok(after(0.8, "tradeoff", false) > after(0.8, "trace", false));
  // A multiple-choice pass on the last try is weak evidence, and still counts as such.
  assert.ok(masteryAfterCheck(0.95, 0.5, { passed: true, multipleChoice: true }) < 0.95);
});

test("free-response pass is discounted below 1", () => {
  const score = discountJudgeScore(true);
  assert.ok(score < 1);
  assert.ok(score > 0.5);
});

test("elo moves toward the score", () => {
  const up = nextElo(1000, 1);
  const down = nextElo(1000, 0);
  assert.ok(up > 1000);
  assert.ok(down < 1000);
});

test("a pass lengthens the recall card and a fail makes it due sooner", () => {
  const now = Date.UTC(2026, 10, 5);
  const passed = reviewCard(newCard("recursion", now), 1, now);
  const failed = reviewCard(passed, 0, now + 86_400_000);
  assert.ok(passed.intervalDays >= 1);
  assert.equal(failed.repetitions, 0);
  assert.equal(failed.intervalDays, 1);
  assert.ok(isDue(failed, failed.dueAt));
  assert.ok(retrievability(passed, now) > 0.9);
});

test("a failed kept chunk is due sooner than a clean pass, and a third-try score resets the card", () => {
  const now = Date.UTC(2026, 10, 5);
  const clean = reviewCard(newCard("add", now, "src/app.ts:add"), 1, now);
  const later = now + 2 * 86_400_000;
  const cleanAgain = reviewCard(clean, 1, later);
  const failed = reviewCard(reviewCard(newCard("total", now, "src/app.ts:total"), 1, now), 0, later);
  const thirdTry = reviewCard(newCard("scale", now, "src/app.ts:scale"), 1 / 3, now);
  assert.ok(cleanAgain.intervalDays > failed.intervalDays);
  assert.equal(failed.repetitions, 0);
  assert.equal(thirdTry.repetitions, 0);
  assert.equal(thirdTry.intervalDays, 1);
  assert.ok(nextMastery(0.5, 0.5, { ...DEFAULT_BKT, guess: MCQ_GUESS }) < nextMastery(0.5, 1, { ...DEFAULT_BKT, guess: MCQ_GUESS }));
});

test("symbol extraction finds a function and chunking keeps it", () => {
  const source = "export function add(a: number, b: number) {\n  return a + b;\n}\n";
  const symbols = extractSymbols("src/add.ts", source);
  assert.ok(symbols.some((symbol) => symbol.name === "add"));
  const chunks = chunkSource("src/add.ts", source);
  assert.ok(chunks.some((chunk) => chunk.text.includes("return a + b")));
});

test("fallback bug flips one comparison and sameCode ignores trailing space", () => {
  const buggy = plantFallbackBug("if (n === 0) return;");
  assert.equal(buggy, "if (n !== 0) return;");
  assert.equal(sameCode("return 1;\n", "return 1;"), true);
});

test("ordering score is 1 for the right order and partial otherwise", () => {
  const question: GeneratedQuestion = {
    kind: "ordering",
    question: "Order the steps",
    referenceAnswer: "a then b then c",
    criteria: [],
    items: ["a", "b", "c"],
    correctOrder: [0, 1, 2],
    conceptTags: [],
  };
  assert.equal(gradeOrdering(question, [0, 1, 2]), 1);
  assert.ok(gradeOrdering(question, [0, 2, 1]) < 1);
  assert.ok(gradeOrdering(question, [0, 2, 1]) > 0);
});

test("project map marks templates as skipped and app code as core", () => {
  const mapped = buildProjectMap([
    { path: "app.py", text: "from routes.tasks import create_task\ndef main():\n  if True:\n    create_task()\n" },
    { path: "routes/tasks.py", text: "def create_task():\n  if not title:\n    return\n" },
    { path: "templates/index.html", text: "<html></html>" },
  ]);
  assert.equal(mapped.find((file) => file.path === "templates/index.html")?.core, false);
  assert.equal(mapped.find((file) => file.path === "app.py")?.core, true);
});

test("file understanding decays when recall lapses", () => {
  const now = Date.now();
  const rows = fileUnderstanding(
    [{ path: "app.py", concepts: ["routing"], passed: true, aiWritten: true, core: true, updatedAt: now }],
    [{ concept: "routing", mastery: 0.9, elo: 1200, attempts: 3, lastSeen: now }],
    () => [{ stability: 1, lastReview: now - 10 * 24 * 60 * 60 * 1000 }],
    now,
  );
  assert.equal(rows[0]?.status === "understood", false);
});

test("a forgotten function in one file does not lower another file on the same concept", () => {
  const now = Date.now();
  const file = (path: string) => ({ path, concepts: ["io"], passed: true, aiWritten: true, core: true, updatedAt: now });
  const [stale, fresh] = fileUnderstanding(
    [file("a.py"), file("b.py")],
    [{ concept: "io", mastery: 0.9, elo: 1200, attempts: 3, lastSeen: now }],
    (item) => item.path === "a.py" ? [{ stability: 1, lastReview: now - 10 * 86_400_000 }] : [],
    now,
  );
  assert.equal(stale.status, "not-yet");
  assert.equal(fresh.status, "understood");
});

test("a pass before the due date leaves the card alone, and a miss always resets it", () => {
  const now = Date.UTC(2026, 10, 5);
  const day = 86_400_000;
  const first = advanceCard(newCard("io", now, "Camera.read"), "remembered", 1, now);
  assert.equal(first.intervalDays, 1);
  assert.deepEqual(advanceCard(advanceCard(first, "remembered", 1, now + 1000), "remembered", 1, now + 2000), first);
  const second = advanceCard(first, "remembered", 1, now + day);
  assert.equal(second.intervalDays, 6);
  const missed = advanceCard(second, "forgot", 0, now + 2 * day);
  assert.equal(missed.repetitions, 0);
  assert.equal(missed.dueAt, now + 3 * day);
  assert.deepEqual(advanceCard(second, "forgot", 0.83, now + 2 * day), missed, "a nearly right answer is still a miss");
});

test("no review with a miss waits as long as before, whatever the rest scored", () => {
  const day = 86_400_000;
  const right: ReviewResult = { missed: false, solved: true, score: 1 };
  const retried: ReviewResult = { missed: true, solved: true, score: 0.5 };
  const nearly: ReviewResult = { missed: true, solved: true, score: 0.83 };
  const never: ReviewResult = { missed: true, solved: false, score: 0.83 };
  const card = { ...newCard("io", 0, "Camera.read"), intervalDays: 6, repetitions: 2, lastReview: 1, dueAt: 6 * day };
  const next = (results: ReviewResult[], now = card.dueAt) => {
    const { outcome, score } = reviewOutcome(results)!;
    return advanceCard(card, outcome, score, now);
  };
  assert.equal(next([right, right]).intervalDays, 15);
  assert.equal(next([retried]).intervalDays, 3);
  assert.equal(next([retried, right, right]).intervalDays, 3);
  assert.equal(next([nearly, right]).intervalDays, 4);
  for (const results of [[never], [never, right], [right, never, right], [retried, retried]]) {
    assert.equal(next(results).intervalDays, 1);
    assert.equal(next(results).repetitions, 0);
  }
  // Reviewed early: a miss never pushes the due date back.
  assert.equal(next([nearly, right], card.dueAt - day).dueAt, card.dueAt);
  assert.equal(next([never], card.dueAt - 1000).dueAt, card.dueAt);
  assert.equal(next([retried], day).dueAt, 4 * day);
});

test("credit for a question comes from the tries or the best partial answer", () => {
  assert.equal(questionCredit(true, 1, 0), 1);
  assert.equal(questionCredit(true, 2, 0), 0.5);
  assert.equal(questionCredit(true, 3, 0.83), 0.83);
  assert.equal(questionCredit(false, 2, 0.83), 0.83);
});

test("the size and history of a function set how many questions a review starts with", () => {
  const fresh = { repetitions: 1, lastReview: 1 };
  assert.deepEqual([0, 1.9, 2, 4.9, 5, 40].map((value) => plannedQuestions(value, fresh)), [1, 1, 2, 2, 3, 3]);
  const remembered = { repetitions: 3, lastReview: 1 };
  assert.deepEqual([1, 2, 5].map((value) => plannedQuestions(value, remembered)), [1, 1, 2]);
  const forgotten = { repetitions: 0, lastReview: 1 };
  assert.deepEqual([1, 2, 5].map((value) => plannedQuestions(value, forgotten)), [2, 3, 4]);
});

test("a miss adds one follow-up, and two misses in a row end the review", () => {
  const right: ReviewResult = { missed: false, solved: true, score: 1 };
  const wrong: ReviewResult = { missed: true, solved: false, score: 0 };
  const retried: ReviewResult = { missed: true, solved: true, score: 0.5 };
  assert.equal(asksAnother(1, [right]), false);
  assert.equal(asksAnother(1, [wrong]), true);
  assert.equal(asksAnother(1, [wrong, right]), false);
  assert.equal(totalQuestions(3, [wrong, right, wrong]), 4);
  assert.equal(totalQuestions(4, [wrong]), 4);
  assert.equal(asksAnother(3, [wrong, wrong]), false);
  assert.equal(reviewOutcome([retried, retried])!.outcome, "forgot");
  assert.deepEqual(reviewOutcome([retried, right]), { outcome: "slipped", score: 0.5 });
  assert.deepEqual(reviewOutcome([right, wrong]), { outcome: "forgot", score: 0 });
  assert.deepEqual(reviewOutcome([right]), { outcome: "remembered", score: 1 });
  assert.equal(reviewOutcome([{ missed: false, solved: false, score: null }]), undefined);
  assert.equal(reviewOutcome([]), undefined);
  const openMiss = { ...wrong, open: true };
  assert.deepEqual(reviewOutcome([openMiss, right]), { outcome: "slipped", score: 0.5 });
  assert.equal(reviewOutcome([openMiss])!.outcome, "forgot");
  assert.equal(reviewOutcome([openMiss, wrong])!.outcome, "forgot");
  assert.equal(reviewOutcome([openMiss, { ...right, open: true }])!.outcome, "forgot", "another open question settles nothing");
  assert.equal(reviewOutcome([right, openMiss])!.outcome, "forgot", "an earlier answer does not settle a later miss");
});

test("similar code embeds closer than unrelated text", () => {
  const code = embed("function add(a, b) { return a + b; }");
  const near = embed("function sum(x, y) { return x + y; }");
  const far = embed("the weather is rain and clouds");
  assert.ok(cosine(code, near) > cosine(code, far));
});
