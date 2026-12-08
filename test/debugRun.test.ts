import assert from "node:assert/strict";
import test from "node:test";
import { canRunDebugLocally, parseDebugCases, runDebugCases } from "../src/debugRun";

const cases = [
  { id: "plain", fn: "total", args: [2, 3], expected: 5, explanation: "Look at how the two numbers are combined." },
  { id: "zero", fn: "total", args: [0, 4], expected: 4, explanation: "Look at a call where the first number is zero." },
];

test("a matching function passes and a wrong one fails without calling a model", async () => {
  const good = await runDebugCases("function total(a, b) { return a + b; }", "javascript", cases);
  assert.equal(good.kind, "ran");
  if (good.kind !== "ran") return;
  assert.deepEqual(good.results.map((item) => item.passed), [true, true]);

  const bad = await runDebugCases("function total(a, b) { return a - b; }", "javascript", cases);
  assert.equal(bad.kind, "ran");
  if (bad.kind !== "ran") return;
  assert.deepEqual(bad.results.map((item) => item.passed), [false, false]);
  assert.equal(bad.results[0].evidence, "This call did not return the expected result.");
});

test("a loop is stopped instead of hanging", async () => {
  const started = Date.now();
  const run = await runDebugCases("function total() { while (true) {} }", "javascript", [
    { id: "hang", fn: "total", args: [], expected: 1, explanation: "Look at whether the function finishes." },
  ]);
  assert.ok(Date.now() - started < 3000);
  assert.equal(run.kind, "ran");
  if (run.kind !== "ran") return;
  assert.equal(run.results[0].passed, false);
  assert.match(run.results[0].evidence, /timed out|could not run/i);
});

test("typescript runs when this node can strip types, otherwise it is not local", async () => {
  if (!canRunDebugLocally("typescript")) {
    assert.equal(canRunDebugLocally("typescript"), false);
    return;
  }
  const run = await runDebugCases(
    "function total(a: number, b: number): number { return a + b; }",
    "typescript",
    [{ id: "add", fn: "total", args: [1, 2], expected: 3, explanation: "Look at the two parameters." }],
  );
  assert.equal(run.kind, "ran");
  if (run.kind !== "ran") return;
  assert.equal(run.results[0].passed, true);
});

test("a rewritten function can use Math and still pass", async () => {
  const run = await runDebugCases(
    "function cents(amount) { return Math.round(amount); }",
    "javascript",
    [{ id: "round", fn: "cents", args: [2.5], expected: 3, explanation: "Look at how the amount is rounded." }],
  );
  assert.equal(run.kind, "ran");
  if (run.kind !== "ran") return;
  assert.equal(run.results[0].passed, true);
});

test("python is not graded by the local runner", () => {
  assert.equal(canRunDebugLocally("python"), false);
  assert.equal(canRunDebugLocally("javascript"), true);
});

test("cases without a function name or an explanation are dropped", () => {
  const parsed = parseDebugCases([
    { id: "ok", fn: "total", args: [1], expected: 1, explanation: "Look at the first parameter." },
    { id: "bad", fn: "total()", args: [], expected: 1, explanation: "Look here." },
    { id: "none", fn: "total", args: [], expected: 1, explanation: "   " },
  ]);
  assert.deepEqual(parsed.map((item) => item.id), ["ok"]);
});
