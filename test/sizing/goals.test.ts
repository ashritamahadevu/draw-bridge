import assert from "node:assert/strict";
import test from "node:test";
import { planForEdits, questionFocus, reviewTargets } from "../../src/heldReview";
import { conceptOf, type LearnerPreferences } from "../../src/sizing/chunkPolicy";
import { allowedKindsFor, eligibleGoals, isOpenGoal, nextReviewGoal, planGoals, QUESTION_GOALS } from "../../src/sizing/goals";
import { questionContext } from "../../src/sizing/questionContext";
import type { UnitFact } from "../../src/sizing/types";
import type { GoalProgress } from "../../src/types";

const NOW = Date.parse("2026-11-11T00:00:00Z");

function fact(overrides: Partial<UnitFact> = {}): UnitFact {
  return {
    unit: "sum", file: "src/math.ts", language: "ts", kind: "function", startLine: 1, endLine: 12, lines: 12,
    signature: "function sum(xs: number[])", code: "function sum(xs: number[]) { return xs.length; }",
    branches: 2, loops: 1, recursive: false, stateChanges: 1, calls: ["push", "check"], callers: [], riskTags: [],
    mastery: 0.5, aiShare: 1, centrality: 0.2, logic: 3.5, risk: 1, formulaValue: 5, ...overrides,
  };
}

const TRACED: GoalProgress = { trace: { attempts: 2, passes: 1, lastSeen: 1 } };

function student(mastery: number | undefined, goals: GoalProgress = {}, extra: Partial<LearnerPreferences> = {}): LearnerPreferences {
  const concept = conceptOf(fact());
  return {
    preset: "standard", now: NOW,
    masteryByConcept: mastery === undefined ? {} : { [concept]: mastery },
    goalsByConcept: { [concept]: goals },
    ...extra,
  };
}

test("goals open as mastery grows", () => {
  assert.deepEqual(eligibleGoals(fact(), student(undefined)), ["trace", "purpose"]);
  assert.deepEqual(eligibleGoals(fact(), student(0.5, TRACED)), ["trace", "purpose", "failure", "complexity", "change"]);
  assert.deepEqual(eligibleGoals(fact(), student(0.8, TRACED)), [...QUESTION_GOALS]);
  assert.ok(eligibleGoals(fact(), student(0.5, TRACED, { preset: "deep" })).includes("tradeoff"));
  assert.ok(!eligibleGoals(fact(), student(0.9)).includes("tradeoff"), "a tradeoff waits for a passed trace");
  assert.ok(!eligibleGoals(fact(), student(0.9, TRACED, { preset: "quick" })).includes("tradeoff"));
});

test("a passed trace opens the next goals even when mastery went to other tags", () => {
  assert.ok(eligibleGoals(fact(), student(undefined, TRACED)).includes("failure"));
});

test("a goal needs something in the code to ask about", () => {
  const plain = fact({ branches: 0, loops: 0, calls: [], callers: [], riskTags: [], formulaValue: 1 });
  const prefs: LearnerPreferences = { preset: "deep", now: NOW, masteryByConcept: { [conceptOf(plain)]: 0.95 }, goalsByConcept: { [conceptOf(plain)]: TRACED } };
  assert.deepEqual(eligibleGoals(plain, prefs), ["trace"]);
  assert.deepEqual(eligibleGoals(plain, prefs, { hasRequest: true }), ["trace", "purpose"]);
});

test("the next goal is one not passed yet, then the least tried, then the oldest", () => {
  const next = (goals: GoalProgress) => planGoals([{ unit: fact() }], student(0.5, goals))[0];
  const seen = (attempts: number, passes: number, lastSeen: number) => ({ attempts, passes, lastSeen });
  assert.equal(next({}), "trace");
  assert.equal(next(TRACED), "purpose");
  assert.equal(next({ trace: seen(1, 1, 1), purpose: seen(1, 0, 9) }), "failure");
  const all = { trace: seen(2, 2, 5), purpose: seen(1, 1, 9), failure: seen(1, 1, 3), complexity: seen(2, 1, 1), change: seen(3, 1, 1) };
  assert.equal(next(all), "failure");
});

test("a longer check mixes goals and keeps at least half of them closed", () => {
  for (const mastery of [undefined, 0.5, 0.95]) {
    for (const preset of ["quick", "standard", "deep"]) {
      for (let count = 1; count <= 6; count += 1) {
        const units = Array.from({ length: count }, (_, index) => ({ unit: fact({ unit: "f" + index }) }));
        const goals = planGoals(units, student(mastery, TRACED, { preset }));
        assert.equal(goals.length, count);
        if (count >= 2) assert.ok(goals.filter((goal) => isOpenGoal(goal)).length <= count / 2, goals.join());
        assert.ok(goals.filter((goal) => goal === "tradeoff").length <= 1);
      }
    }
  }
  const four = planGoals(Array.from({ length: 4 }, () => ({ unit: fact() })), student(0.5, TRACED));
  assert.equal(new Set(four).size, 4);
});

test("strictness and an exam change the formats, and an eligible goal always has one", () => {
  assert.deepEqual(allowedKindsFor("trace", student(0.5, {}, { strictness: "lenient" })), ["multiple-choice"]);
  assert.deepEqual(allowedKindsFor("purpose", student(0.5, {}, { strictness: "strict" })), ["free-text"]);
  const strictDeep = student(0.5, {}, { preset: "deep", strictness: "strict" });
  assert.deepEqual(allowedKindsFor("trace", strictDeep, { unit: fact({ formulaValue: 9 }) }), ["debug"]);
  assert.deepEqual(allowedKindsFor("trace", strictDeep, { unit: fact({ formulaValue: 3 }) }), ["free-text"]);
  assert.deepEqual(allowedKindsFor("trace", strictDeep, { unit: fact({ formulaValue: 9 }), debug: false }), ["free-text"]);
  assert.deepEqual(allowedKindsFor("trace", student(0.5, {}, { preset: "quick", strictness: "strict" })), ["multiple-choice"]);
  assert.ok(!allowedKindsFor("trace", student(0.5)).includes("debug"));
  const exam = student(0.5, {}, { examDate: new Date(NOW + 2 * 86_400_000).toISOString() });
  assert.ok(allowedKindsFor("trace", exam).includes("debug"));
  for (const preset of ["quick", "standard", "deep"]) {
    for (const strictness of ["lenient", "standard", "strict"]) {
      for (const mastery of [0.1, 0.5, 0.95]) {
        const prefs = student(mastery, TRACED, { preset, strictness });
        for (const goal of eligibleGoals(fact(), prefs)) {
          assert.ok(allowedKindsFor(goal, prefs, { unit: fact() }).length > 0, [preset, strictness, goal].join());
        }
        assert.ok(allowedKindsFor("trace", prefs).length > 0);
      }
    }
  }
});

test("a review follows an open question with a trace", () => {
  const prefs = student(0.9, TRACED);
  for (const goal of ["purpose", "tradeoff", "change"] as const) {
    assert.equal(nextReviewGoal(fact(), prefs, [goal]), "trace");
  }
  assert.ok(!isOpenGoal(nextReviewGoal(fact(), prefs, ["purpose", "trace"])));
  assert.equal(nextReviewGoal(fact(), prefs, ["trace"]), "purpose");
});

test("the context names callers, callees and the request, and stays short", () => {
  const caller = fact({ unit: "report", signature: "function report(rows)", code: "function report(rows) {\n  const all = rows.flat();\n  return sum(all);\n}" });
  const callee = fact({ unit: "check", signature: "function check(x)" });
  const target = fact({ callers: ["report"] });
  const units = [target, caller, callee, fact({ unit: "other", signature: "function other()" })];
  const text = questionContext(target, units, "Add a total to the report");
  for (const part of ["Add a total to the report", "function report(rows)", "return sum(all);", "function check(x)"]) assert.ok(text.includes(part), part);
  assert.ok(!text.includes("function other()"));
  assert.equal(questionContext(fact({ calls: [] }), []), "");
  const long = questionContext(target, units, "x".repeat(5000));
  assert.ok(long.length <= 1500 && long.includes("function report(rows)"));
});

test("a planned edit carries its goal, concept and context to the question", async () => {
  const source = "function score(x) {\n  if (x > 0) return helper(x);\n  return 0;\n}\nfunction helper(x) {\n  if (x > 9) return 9;\n  return x;\n}\n";
  const edit = { agent: "paste", filePath: "C:/w/a.js", snippet: source, hunks: [{ newText: source }], created: true, next: source, userPrompt: "Cap the score at nine" };
  const plan = (goalsByConcept: LearnerPreferences["goalsByConcept"]) => planForEdits([edit as never], { preset: "standard", now: NOW, goalsByConcept });
  const { chunks } = await plan({});
  assert.ok(chunks.length > 0);
  assert.equal(chunks[0].goal, "trace");
  assert.ok(chunks[0].context.includes("Cap the score at nine"));
  const later = await plan({ [chunks[0].concept]: TRACED });
  assert.equal(later.chunks.length, chunks.length, "goals never change how many questions there are");
  assert.notEqual(later.chunks[0].goal, "trace");
  const target = reviewTargets(later.chunks, { code: "", filePath: "" })[0];
  const focus = questionFocus(target, { preset: "standard", now: NOW });
  assert.equal(focus.goal, later.chunks[0].goal);
  assert.equal(focus.questionContext, later.chunks[0].context);
  assert.ok(focus.allowedKinds.length > 0 && !focus.allowedKinds.includes("debug"));
});
