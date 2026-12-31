import assert from "node:assert/strict";
import test from "node:test";
import { discountJudgeScore, graderErrors, masteryAfterCheck, nextElo, nextMastery, DEFAULT_BKT, MAX_MASTERY, MCQ_GUESS } from "../src/memory/bkt";
import { missedFloors, qualifiedStage, rankStats } from "../src/dashboard/rank";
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
      assert.ok(after(prior, goal, true) >= Math.min(prior, MAX_MASTERY), goal + " pass at " + prior);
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

test("a function is 90% remembered on its due date, whatever its interval", () => {
  let card = newCard("io", 0);
  for (let now = 1_000, review = 0; review < 4; review += 1, now = card.dueAt) {
    card = advanceCard(card, "remembered", 1, now);
    assert.ok(Math.abs(retrievability(card, card.dueAt) - 0.9) < 1e-9, card.intervalDays + " days");
  }
});

test("a run of right answers never pins a concept, so later misses still lower it", () => {
  const answer = (mastery: number, right: boolean) =>
    Math.round(masteryAfterCheck(mastery, right ? 1 : 0, { passed: right, multipleChoice: true }) * 1000) / 1000;
  let mastery = DEFAULT_BKT.prior;
  for (let i = 0; i < 30; i += 1) mastery = answer(mastery, true);
  assert.equal(mastery, MAX_MASTERY);
  // Concepts saved at 1 before the limit come unstuck too.
  for (const start of [mastery, 1]) {
    const once = answer(start, false);
    assert.ok(once < MAX_MASTERY && once > 0.6, "one miss: " + once);
    assert.ok(answer(answer(once, false), false) < 0.3);
  }
});

const statsOf = (input: Partial<Parameters<typeof rankStats>[0]>) => rankStats({ mastery: [], recall: [], reviews: [], now: 0, ...input });

test("IQ and Range cover 0 to 100 for students who get none to all of their questions right", () => {
  const random = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  /** Eight concepts, 40 questions each, half multiple choice and half written. */
  const student = (skill: number, seed: number) => {
    const next = random(seed);
    return statsOf({ mastery: Array.from({ length: 8 }, () => {
      let mastery = DEFAULT_BKT.prior;
      for (let i = 0; i < 40; i += 1) {
        const multipleChoice = next() < 0.5;
        const passed = next() < skill;
        mastery = masteryAfterCheck(mastery, multipleChoice ? Number(passed) : discountJudgeScore(passed), { passed, multipleChoice });
      }
      return mastery;
    }) });
  };
  const iq = new Set<number>();
  const range = new Set<number>();
  const typical = [0, 0.25, 0.5, 0.75, 1].map((skill) => {
    const runs = Array.from({ length: 200 }, (_, seed) => student(skill, seed + 1));
    return runs.reduce((sum, run) => sum + run.iq, 0) / runs.length;
  });
  for (let skill = 0; skill <= 20; skill += 1) for (let seed = 1; seed <= 200; seed += 1) {
    const stats = student(skill / 20, seed);
    iq.add(Math.round(stats.iq)); range.add(stats.range);
  }
  assert.deepEqual(Array.from({ length: 101 }, (_, value) => value).filter((value) => !iq.has(value)), []);
  assert.deepEqual([...range].sort((a, b) => a - b), [0, 12.5, 25, 37.5, 50, 62.5, 75, 87.5, 100]);
  assert.ok(typical[0] < 5 && typical[4] === 100, typical.join());
  assert.ok(typical[2] > 40 && typical[2] < 75, "half right: " + typical[2]);
  typical.slice(1).forEach((value, index) => assert.ok(value > typical[index], typical.join()));

  // Written answers alone reach both ends too.
  const written = (passed: boolean) => {
    let mastery = DEFAULT_BKT.prior;
    for (let i = 0; i < 40; i += 1) mastery = masteryAfterCheck(mastery, discountJudgeScore(passed), { passed, multipleChoice: false });
    return Math.round(statsOf({ mastery: [mastery] }).iq);
  };
  assert.deepEqual([written(false), written(true)], [0, 100]);
});

test("each stage opens at the number of concepts the rank table gives", () => {
  const rest = { iq: 100, recall: 100, grit: 100, streak: 100, total: 100, followups: 5 };
  const stageWith = (concepts: number) => qualifiedStage({ ...rest, range: statsOf({ mastery: Array(concepts).fill(0.8) }).range });
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8].map(stageWith), ["squire", "knight", "knight", "wizard", "wizard", "king", "king"]);
  assert.deepEqual(missedFloors("knight", { ...rest, range: 37.5 }), []);
});

test("Grit and Streak cover 0 to 100, and only a check left unanswered counts against them", () => {
  type Review = { outcome: string; answer?: string };
  const checks = (groups: Review[][]) => statsOf({ reviews: groups.flatMap((group, index) =>
    group.map((review) => ({ source: "agent", groupId: "g" + index, occurredAt: index, ...review }))) });
  const passed = { outcome: "pass" };
  const skipped = { outcome: "bypass" };
  const streaks = Array.from({ length: 13 }, (_, count) => checks([[skipped], ...Array(count).fill([passed])]).streak);
  assert.deepEqual(streaks, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 100, 100]);
  const grit = new Set<number>();
  for (let count = 0; count <= 20; count += 1) for (let partial = 0; partial <= 20 - count; partial += 1) for (let answered = 0; answered <= 5; answered += 1) {
    const part = Array.from({ length: 5 }, (_, index) => (index < answered ? passed : skipped));
    grit.add(Math.round(checks([...Array(count).fill([passed]), ...Array(partial).fill(part), ...Array(20 - count - partial).fill([skipped])]).grit));
  }
  assert.deepEqual(Array.from({ length: 101 }, (_, value) => value).filter((value) => !grit.has(value)), []);

  // One answer does not cover for skipping the rest of the check.
  assert.deepEqual([checks([[passed, skipped, skipped, skipped]]).grit, checks([[passed, skipped, skipped, skipped]]).streak], [25, 10]);
  const alone = (review: Review) => { const stats = checks([[review]]); return [stats.grit, stats.streak]; };
  // Wrong and then explained, or answered when the grader was down.
  assert.deepEqual(alone({ outcome: "explained", answer: "It returns 6" }), [100, 10]);
  assert.deepEqual(alone({ outcome: "ungraded", answer: "It returns 6" }), [100, 10]);
  for (const outcome of ["explained", "ungraded", "bypass"]) assert.deepEqual(alone({ outcome, answer: "" }), [0, 0], outcome);
  assert.deepEqual(alone({ outcome: "bypass", answer: "It returns 6" }), [0, 0]);
});

test("everyday review habits put Recall anywhere from 0 to 100", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 5);
  const reviews = [1, 2].map((id) => ({ groupId: String(id), occurredAt: start, outcome: "pass", source: "recall" }));
  /** A number of functions, ten unless given, reviewed on every due date for `studied` days, with the last review of `missed` of them wrong, then `away` days off. */
  const recallAfter = (studied: number, missed: number, away: number, functions = 10) => {
    const end = start + studied * day;
    const cards = Array.from({ length: functions }, (_, index) => {
      let card = advanceCard(newCard("io", start), "remembered", 1, start);
      while (card.dueAt < end) card = advanceCard(card, "remembered", 1, card.dueAt);
      return { ...advanceCard(card, index < missed ? "forgot" : "remembered", 1, Math.max(end, card.dueAt)), topic: "f" + index };
    });
    const now = Math.max(...cards.map((card) => card.lastReview)) + away * day;
    return rankStats({ mastery: [], recall: cards, reviews, now }).recall;
  };
  assert.equal(recallAfter(7, 0, 0), 100);
  assert.equal(recallAfter(7, 10, 0), 0);
  assert.equal(recallAfter(7, 5, 0), 55.6);
  const reached = new Set<number>();
  // A small project up to a term's worth of functions, and anything up to a summer off.
  for (const functions of [5, 10, 30]) {
    for (let missed = 0; missed <= functions; missed += 1) {
      for (let away = 0; away <= 84; away += 1) {
        // Someone who just started, and someone a week in.
        for (const studied of [1, 7]) reached.add(Math.round(recallAfter(studied, missed, away, functions)));
      }
    }
  }
  const gaps = Array.from({ length: 101 }, (_, value) => value).filter((value) => !reached.has(value));
  assert.deepEqual(gaps, []);
  // Missing more, or staying away longer, never raises it.
  assert.ok(recallAfter(7, 3, 0) > recallAfter(7, 4, 0));
  assert.ok(recallAfter(7, 3, 20) < recallAfter(7, 3, 10));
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
