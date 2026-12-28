import assert from "node:assert/strict";
import test from "node:test";
import { unitLines } from "../src/unitRange";

const FILE = [
  "import cv2",
  "",
  "class Camera:",
  "    def read(self):",
  "        return None",
  "",
  "def should_quit():",
  "    return False",
  "",
].join("\n");

test("planned lines are used when they still hold the function", () => {
  assert.deepEqual(unitLines(FILE, "def should_quit():\n    return False", 7, 8), { startLine: 7, endLine: 8 });
});

test("snippet line numbers are ignored when those lines are a different function", () => {
  assert.deepEqual(unitLines(FILE, "def should_quit():\n    return False", 1, 2), { startLine: 7, endLine: 8 });
});

test("the nearest copy is chosen when the same function text appears twice", () => {
  const text = "def tick():\n    return 1\n\ndef other():\n    return 0\n\ndef tick():\n    return 1\n";
  assert.deepEqual(unitLines(text, "def tick():\n    return 1", 7, 8), { startLine: 7, endLine: 8 });
});
