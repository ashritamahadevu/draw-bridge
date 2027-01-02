import assert from "node:assert/strict";
import test from "node:test";
import { shuffle, shuffleAnswers, shuffleSteps } from "../../src/shuffle";
import type { GeneratedQuestion } from "../../src/types";

/** The same numbers on every run, so an even spread is a fact and not luck. */
function numbers(): () => number {
  let state = 7;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function tally(runs: number, draw: () => string): Map<string, number> {
  const seen = new Map<string, number>();
  for (let i = 0; i < runs; i += 1) {
    const key = draw();
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return seen;
}

function assertEven(seen: Map<string, number>, kinds: number, runs: number): void {
  assert.equal(seen.size, kinds, [...seen.keys()].join(" "));
  for (const [key, count] of seen) {
    assert.ok(Math.abs(count / runs - 1 / kinds) < 0.02, key + " came up " + count + " of " + runs);
  }
}

test("the right option lands in every slot equally often, whichever slot the model chose", () => {
  for (const correctIndex of [0, 1, 2, 3]) {
    const random = numbers();
    const question: GeneratedQuestion = { kind: "multiple-choice", question: "?", referenceAnswer: "x", criteria: [], conceptTags: [], options: ["a", "b", "c", "d"], correctIndex };
    assertEven(tally(20_000, () => {
      const shown = shuffleAnswers(question, random);
      assert.equal(shown.options?.[shown.correctIndex ?? -1], question.options?.[correctIndex]);
      return String(shown.correctIndex);
    }), 4, 20_000);
    assert.deepEqual(question.options, ["a", "b", "c", "d"], "the original is left alone");
  }
});

test("three steps come up in every order but the solved one, equally often", () => {
  const random = numbers();
  const seen = tally(20_000, () => shuffleSteps(["a", "b", "c"], random).items.join(""));
  assert.equal(seen.has("abc"), false);
  assertEven(seen, 5, 20_000);
});

test("two steps are a coin flip, because always reversing them would give the answer away", () => {
  const random = numbers();
  assertEven(tally(20_000, () => shuffleSteps(["a", "b"], random).items.join("")), 2, 20_000);
});

test("the answer says where each item landed", () => {
  const { items, answer } = shuffle(["a", "b", "c", "d"], numbers());
  assert.deepEqual(answer.map((slot) => items[slot]), ["a", "b", "c", "d"]);
});
