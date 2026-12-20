import "./network/installVscodeStub";
import assert from "node:assert/strict";
import test from "node:test";
import { buildGeneratePrompt, buildJudgePrompt, parseGeneratedPayload } from "../src/llm";
import type { GeneratedQuestion } from "../src/types";

const debugJson = JSON.stringify({
  kind: "debug",
  question: "The sum is wrong.",
  referenceAnswer: "function total(a, b) { return a + b; }",
  buggyCode: "function total(a, b) { return a - b; }",
  cases: [
    { id: "add", fn: "total", args: [2, 3], expected: 5, explanation: "Look at how the two numbers are combined." },
    { id: "zero", fn: "total", args: [0, 4], expected: 4, explanation: "Look at a call where the first number is zero." },
  ],
  criteria: [
    { id: "add", text: "The numbers are combined.", hint: "Look at how the two numbers are combined.", critical: true },
    { id: "zero", text: "A zero input is handled.", hint: "Look at a call where the first number is zero.", critical: true },
  ],
  conceptTags: ["control-flow"],
  flagged: false,
});

test("debug JSON without cases is rejected and explanations stay on the question", () => {
  const empty = JSON.stringify({ ...JSON.parse(debugJson), cases: [] });
  assert.throws(() => parseGeneratedPayload(empty, "debug"), /at least two cases/);
  const question = parseGeneratedPayload(debugJson, "debug");
  assert.equal(question.kind, "debug");
  assert.equal(question.debugCases?.length, 2);
  assert.equal(question.debugCases?.[0].explanation, "Look at how the two numbers are combined.");
  assert.equal(question.criteria[0].id, "add");
  assert.equal(question.criteria[0].hint, "Look at how the two numbers are combined.");
});

test("the model may choose the question kind within the preset", () => {
  const prompt = buildGeneratePrompt("function total(a, b) { return a + b; }", "javascript", "choose", ["multiple-choice", "ordering"]);
  assert.match(prompt, /Allowed kinds: multiple-choice, ordering/);
  assert.match(prompt, /Choose the one question kind/);
  const chosen = parseGeneratedPayload(JSON.stringify({
    kind: "ordering",
    question: "Order the steps",
    referenceAnswer: "add then return",
    items: ["return", "add"],
    correctOrder: [1, 0],
    conceptTags: ["control-flow"],
    flagged: false,
  }), "choose");
  assert.equal(chosen.kind, "ordering");
});

test("the debug prompt asks for cases before grading", () => {
  const prompt = buildGeneratePrompt("function total(a, b) { return a + b; }", "javascript", "debug");
  assert.match(prompt, /2 to 4 cases/);
  assert.match(prompt, /"explanation"/);
});

test("a non-JS debug question asks the judge to score only the stored cases", () => {
  const question = parseGeneratedPayload(debugJson, "debug");
  const prompt = buildJudgePrompt("function total(a, b) { return a + b; }", "python", question, "function total(a, b) { return a - b; }");
  assert.match(prompt, /Do not invent tests/);
  assert.match(prompt, /"id":"add"/);
  assert.match(prompt, /"expected":5/);
  const unrelated: GeneratedQuestion = { ...question, kind: "free-text", debugCases: undefined };
  assert.doesNotMatch(buildJudgePrompt("code", "python", unrelated, "because"), /Do not invent tests/);
});

test("the judge prompt asks for miss feedback that does not give the answer away", () => {
  const question = parseGeneratedPayload(debugJson, "debug");
  const prompt = buildJudgePrompt("function total(a, b) { return a + b; }", "python", { ...question, kind: "free-text", debugCases: undefined }, "because");
  assert.match(prompt, /"feedback"/);
  assert.match(prompt, /Do not state the return value/);
});
