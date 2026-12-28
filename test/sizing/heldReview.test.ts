import assert from "node:assert/strict";
import test from "node:test";
import type { AgentEdit } from "../../src/agentProtocol";
import { checkShapeFor, collapseEdits, modelKindFor, planForEdits, reviewTargets } from "../../src/heldReview";
import { analyzeFile } from "../../src/sizing/analyze";
import { chunkSizeFor, planPreset } from "../../src/sizing/chunkPolicy";
import { draftPlan } from "../../src/sizing/plan";
import { questionForChunk } from "../../src/sizing/questions";
import { unitsTouchedByEdit } from "../../src/sizing/touched";

const FIRST = `function once(fn) {
  let called = false;
  return function (...args) {
    if (!called) {
      called = true;
      return fn.apply(this, args);
    }
  };
}
`;

const SECOND = `function twice(fn) {
  return function (...args) {
    fn.apply(this, args);
    return fn.apply(this, args);
  };
}
`;

function edit(filePath: string, snippet: string, previous = ""): AgentEdit {
  const next = previous + snippet;
  return {
    agent: "claude-code",
    filePath,
    snippet,
    hunks: [{ oldText: previous, newText: snippet }],
    created: previous.length === 0,
    next,
    restore: { previous, next },
  };
}

test("quick and lenient checks cover the whole change; standard and deep walk chunks", () => {
  assert.equal(checkShapeFor({ preset: "quick" }), "general");
  assert.equal(checkShapeFor({ preset: "standard", strictness: "lenient" }), "general");
  assert.equal(checkShapeFor({ preset: "standard" }), "chunks");
  assert.equal(checkShapeFor({ preset: "deep" }), "chunks");
  assert.equal(checkShapeFor({ preset: "quick", strictness: "strict" }), "chunks");
});

test("collapseEdits keeps the original text and the file after the last write", () => {
  const collapsed = collapseEdits([
    edit("/ws/a.js", FIRST),
    edit("/ws/a.js", SECOND, FIRST),
    edit("/ws/b.js", FIRST),
  ]);
  assert.equal(collapsed.length, 2);
  const fileA = collapsed.find((item) => item.filePath.endsWith("a.js"));
  assert.equal(fileA?.restore?.previous, "");
  assert.equal(fileA?.restore?.next, FIRST + SECOND);
  assert.match(fileA?.snippet ?? "", /function once/);
  assert.match(fileA?.snippet ?? "", /function twice/);
});

function branched(name: string): string {
  return `function ${name}(x) {\n  if (x > 0) return 1;\n  if (x < 0) return -1;\n  return 0;\n}\n`;
}

function many(count: number): string {
  return Array.from({ length: count }, (_, index) => branched(`f${index}`)).join("\n");
}

function wide(name: string): string {
  const arms = Array.from({ length: 40 }, (_, index) => `  if (x === ${index}) return ${index};`).join("\n");
  return `function ${name}(x) {\n${arms}\n  return -1;\n}\n`;
}

async function treeSitterPlan(filePath: string, source: string, prefs: Parameters<typeof planPreset>[0]) {
  const analysis = await analyzeFile(filePath, source);
  const touched = unitsTouchedByEdit(analysis.units, {
    snippet: source,
    hunks: [{ newText: source }],
    created: true,
  });
  return draftPlan(touched, planPreset(prefs));
}

test("question count is the tree-sitter plan for the generated code", async () => {
  const source = many(8);
  const prefs = { preset: "standard" as const };
  const planned = await planForEdits([edit("/ws/a.js", source)], prefs);
  const plan = await treeSitterPlan("/ws/a.js", source, prefs);
  assert.equal(planned.chunks.length, plan.slots.length);
  assert.deepEqual(
    planned.chunks.map((chunk) => chunk.unit),
    plan.slots.map((slot) => slot.unit),
  );
  assert.ok(planned.chunks.length > 1);
  assert.ok(planned.chunks.every((chunk) => chunk.code.includes(`function ${chunk.unit}`)));
});

test("more generated code asks more questions, and a quick budget asks fewer", async () => {
  const small = await planForEdits([edit("/ws/a.js", many(1))], { preset: "standard" });
  const standard = await planForEdits([edit("/ws/a.js", many(8))], { preset: "standard" });
  const quick = await planForEdits([edit("/ws/a.js", many(8))], { preset: "quick" });
  assert.equal(small.chunks.length, 1);
  assert.ok(standard.chunks.length > small.chunks.length);
  assert.ok(quick.chunks.length > 0);
  assert.ok(quick.chunks.length < standard.chunks.length);
});

test("a planned chunk does not carry a tree-sitter-chosen type", async () => {
  const source = wide("classify");
  const presets = ["quick", "standard", "deep"] as const;
  for (const preset of presets) {
    const planned = await planForEdits([edit("/ws/a.js", source)], { preset });
    const plan = await treeSitterPlan("/ws/a.js", source, { preset });
    assert.equal(planned.chunks.length, plan.slots.length);
    assert.equal(planned.chunks[0]?.questionType, undefined);
    assert.equal(plan.slots[0]?.type, undefined);
  }
  assert.equal(modelKindFor("ordering"), "ordering");
  assert.equal(modelKindFor("explain"), "free-text");
  assert.equal(modelKindFor("change"), "debug");
  assert.equal(modelKindFor("multiple_choice"), "multiple-choice");
});

test("quick stays general and each question is only its own function", async () => {
  const source = many(8) + "\nfunction idle() {\n  return 1;\n}\n";
  const quickPrefs = { preset: "quick" as const };
  const standardPrefs = { preset: "standard" as const };
  assert.equal(checkShapeFor(quickPrefs), "general");
  assert.equal(checkShapeFor(standardPrefs), "chunks");
  const quick = await planForEdits([edit("/ws/a.js", source)], quickPrefs);
  const standard = await planForEdits([edit("/ws/a.js", source)], standardPrefs);
  assert.ok(quick.chunks.length < standard.chunks.length);
  assert.equal(standard.chunks.some((chunk) => chunk.unit === "idle"), false);
  const analysis = await analyzeFile("/ws/a.js", source);
  for (const chunk of standard.chunks) {
    const unit = analysis.units.find((item) => item.unit === chunk.unit);
    assert.ok(unit);
    assert.equal(chunk.code.includes(`function ${chunk.unit}`), true);
    assert.equal(chunk.code.includes("function idle"), false);
    assert.equal(chunk.startLine, unit.startLine);
    assert.equal(chunk.endLine, unit.endLine);
    for (const other of standard.chunks) {
      if (other.unit === chunk.unit) continue;
      assert.equal(chunk.code.includes(`function ${other.unit}`), false);
    }
  }
  const targets = reviewTargets(quick.chunks, { code: source, filePath: "/ws/a.js" });
  assert.equal(targets.length, quick.chunks.length);
  assert.ok(targets.every((target) => target.code.includes(`function ${target.unit}`)));
});

test("a general check with nothing scored asks about the whole change", () => {
  const whole = "function idle() {\n  return 1;\n}\n";
  const targets = reviewTargets([], { code: whole, filePath: "/ws/a.js" });
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.code, whole);
  assert.equal(targets[0]?.unit, "/ws/a.js");
});

test("deep names the unit in a change question and quick names it in an ordering question", async () => {
  const source = wide("classify");
  const analysis = await analyzeFile("/ws/a.js", source);
  const unit = analysis.units.find((item) => item.unit === "classify");
  assert.ok(unit);
  for (const preset of ["quick", "deep"] as const) {
    const planned = await planForEdits([edit("/ws/a.js", source)], { preset });
    const chunk = planned.chunks[0];
    assert.ok(chunk);
    const question = questionForChunk(
      { unit: chunk.fact, questionType: "multiple_choice", concept: "control-flow", reason: "" },
      { preset },
    );
    assert.match(question.prompt, /classify/);
    assert.equal(question.code?.includes("function classify"), true);
    assert.equal(chunk.questionType, undefined);
  }
});

test("strict or a nearby exam forces a fragment-sized chunk check", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(chunkSizeFor({ preset: "quick", strictness: "strict", now }), "fragment");
  assert.equal(checkShapeFor({ preset: "quick", strictness: "strict", now }), "chunks");
  assert.equal(chunkSizeFor({ preset: "quick", examDate: "2026-01-10", now }), "fragment");
  assert.equal(checkShapeFor({ preset: "quick", examDate: "2026-01-10", now }), "chunks");
});

test("a changed function keeps its line in the full file", async () => {
  const previous = "const ready = true;\n\nfunction shouldQuit(key) {\n  if (key === \"q\") return true;\n  return false;\n}\n";
  const next = "const ready = true;\nconst QUIT = \"quit\";\n\nfunction shouldQuit(key) {\n  if (key === QUIT) return true;\n  return false;\n}\n";
  const snippet = "function shouldQuit(key) {\n  if (key === QUIT) return true;\n  return false;\n}";
  const planned = await planForEdits([{
    agent: "cursor",
    filePath: "/ws/camera.js",
    snippet,
    hunks: [{ oldText: "function shouldQuit(key) {\n  if (key === \"q\") return true;\n  return false;\n}", newText: snippet }],
    next,
    restore: { previous, next },
  }], { preset: "standard" });
  const chunk = planned.chunks.find((item) => item.unit === "shouldQuit");
  assert.ok(chunk);
  assert.equal(chunk.startLine, 4);
  assert.equal(chunk.code.includes("QUIT"), true);
});

test("a function tree-sitter scores at zero does not add a question", async () => {
  const planned = await planForEdits([edit("/ws/b.js", SECOND)], { preset: "standard" });
  assert.equal(planned.sawUnits, true);
  assert.equal(planned.chunks.length, 0);
});
