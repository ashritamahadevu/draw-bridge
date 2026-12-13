import assert from "node:assert/strict";
import test from "node:test";
import { InsertWindow, quizSnippet, insertedSpans } from "../src/insertWindow";
import { rememberAcceptedSnippet, resetAcceptedSnippets, wasJustAccepted } from "../src/acceptedSnippets";

test("inserted spans account for earlier inserts in the same edit", () => {
  const spans = insertedSpans([
    { rangeOffset: 0, rangeLength: 0, text: "aaa" },
    { rangeOffset: 0, rangeLength: 0, text: "bb" },
  ]);
  assert.deepEqual(spans, [
    { start: 0, end: 3, text: "aaa" },
    { start: 3, end: 5, text: "bb" },
  ]);
});

test("keystrokes add up inside 750ms and reset after it", () => {
  let now = 0;
  const window = new InsertWindow(750, () => now, 2000);
  assert.equal(window.add("a", "x").chars, 1);
  now = 700;
  assert.equal(window.add("a", "y").chars, 2);
  now = 700 + 751;
  assert.equal(window.add("a", "z").chars, 1);
  assert.equal(window.isStreamOpen("a"), false);
});

test("stream pieces add together after a 1s gap and reset after 2s", () => {
  let now = 0;
  const window = new InsertWindow(750, () => now, 2000);
  assert.equal(window.add("a", "abc").chars, 3);
  now = 1000;
  assert.equal(window.add("a", "def").chars, 6);
  assert.equal(window.stream("a")?.text, "abcdef");
  now = 1000 + 2001;
  assert.equal(window.add("a", "ghi").chars, 3);
  assert.equal(window.stream("a")?.text, "ghi");
});

test("a stream under the threshold does not produce a snippet", () => {
  let now = 0;
  const window = new InsertWindow(750, () => now, 2000);
  window.add("a", "abc");
  now = 1000;
  const total = window.add("a", "def");
  assert.equal(quizSnippet(total, 200), "");
  assert.equal(quizSnippet({ text: "x".repeat(200), chars: 200, start: 0 }, 200).length, 200);
});

test("a snippet that just passed is not quizzed again", () => {
  resetAcceptedSnippets();
  assert.equal(wasJustAccepted("code"), false);
  rememberAcceptedSnippet("code");
  assert.equal(wasJustAccepted("code"), true);
  resetAcceptedSnippets();
});
