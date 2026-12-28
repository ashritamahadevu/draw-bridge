/**
 * Offline judge validation harness (plain Node via tsx, not the VS Code host).
 * Uses the extension's own judge prompt, parser and pass rule, so the rates describe what students get.
 */

import "../test/network/installVscodeStub";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runCliPrompt } from "../src/cliRunner";
import { aggregate } from "../src/decision";
import { buildJudgePrompt, PARSER_VERSION, parseJudgeVerdicts, PROMPT_VERSION, resolveModel } from "../src/llm";
import { graderErrors } from "../src/memory/bkt";
import { QUESTION_GOALS } from "../src/sizing/goals";
import type { Criterion, QuestionGoal } from "../src/types";

const NON_CRITICAL_PASS_FRACTION = 0.5;
const FETCH_TIMEOUT_MS = 60_000;
/** Enough to finish in about a minute without hitting most rate limits. */
const PARALLEL = 4;
/** Fewer labels than this per rate say too little to replace the numbers in src/memory/bkt.ts. */
const ENOUGH_LABELS = 20;

type GoldRow = {
  id: string;
  language: string;
  snippet: string;
  question: string;
  referenceAnswer: string;
  criteria: Criterion[];
  studentAnswer: string;
  humanLabel: "pass" | "fail";
  /** Absent means "trace". */
  goal?: QuestionGoal;
  /** Surrounding code, as `questionContext` writes it. */
  context?: string;
};

const evalDir = dirname(fileURLToPath(import.meta.url));
const goldPath = join(evalDir, "gold.jsonl");

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateCriterion(raw: unknown, rowId: string, index: number): string | null {
  if (!isRecord(raw)) return `${rowId}: criteria[${index}] is not an object`;
  if (typeof raw.id !== "string" || !raw.id) return `${rowId}: criteria[${index}].id invalid`;
  if (typeof raw.text !== "string" || !raw.text) return `${rowId}: criteria[${index}].text invalid`;
  if (typeof raw.critical !== "boolean") return `${rowId}: criteria[${index}].critical must be boolean`;
  return null;
}

function validateRow(raw: unknown, lineNum: number): { row?: GoldRow; error?: string } {
  if (!isRecord(raw)) return { error: `line ${lineNum}: not a JSON object` };
  const id = raw.id;
  if (typeof id !== "string" || !id) return { error: `line ${lineNum}: missing id` };
  for (const key of ["language", "snippet", "question", "referenceAnswer", "studentAnswer"] as const) {
    if (typeof raw[key] !== "string") return { error: `${id}: missing or invalid ${key}` };
  }
  if (raw.humanLabel !== "pass" && raw.humanLabel !== "fail") {
    return { error: `${id}: humanLabel must be pass or fail` };
  }
  if (raw.goal !== undefined && !QUESTION_GOALS.includes(raw.goal as QuestionGoal)) {
    return { error: `${id}: unknown goal` };
  }
  if (raw.context !== undefined && typeof raw.context !== "string") {
    return { error: `${id}: context must be a string` };
  }
  if (!Array.isArray(raw.criteria) || raw.criteria.length === 0) {
    return { error: `${id}: criteria must be a non-empty array` };
  }
  for (let i = 0; i < raw.criteria.length; i++) {
    const err = validateCriterion(raw.criteria[i], String(id), i);
    if (err) return { error: err };
  }
  return {
    row: {
      id,
      language: raw.language as string,
      snippet: raw.snippet as string,
      question: raw.question as string,
      referenceAnswer: raw.referenceAnswer as string,
      criteria: raw.criteria as Criterion[],
      studentAnswer: raw.studentAnswer as string,
      humanLabel: raw.humanLabel,
      goal: raw.goal as QuestionGoal | undefined,
      context: raw.context as string | undefined,
    },
  };
}

function loadGold(): { rows: GoldRow[]; malformed: string[] } {
  let text: string;
  try {
    text = readFileSync(goldPath, "utf8");
  } catch (e) {
    console.error(`Cannot read gold file: ${goldPath}`);
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    console.error("Gold file is empty.");
    process.exit(1);
  }
  const rows: GoldRow[] = [];
  const malformed: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]!);
    } catch {
      malformed.push(`line ${i + 1}: invalid JSON`);
      continue;
    }
    const { row, error } = validateRow(parsed, i + 1);
    if (error) malformed.push(error);
    else if (row) rows.push(row);
  }
  return { rows, malformed };
}

function printSchemaSummary(rows: GoldRow[], malformed: string[]): void {
  const pass = rows.filter((r) => r.humanLabel === "pass").length;
  const fail = rows.filter((r) => r.humanLabel === "fail").length;
  console.log("=== Gold set schema validation ===");
  console.log(`File: ${goldPath}`);
  console.log(`Valid rows: ${rows.length}`);
  console.log(`humanLabel pass: ${pass}, fail: ${fail}`);
  if (malformed.length > 0) {
    console.log(`Malformed rows: ${malformed.length}`);
    for (const m of malformed) console.log(`  - ${m}`);
  } else {
    console.log("Malformed rows: 0");
  }
  console.log("");
}

function promptFor(row: GoldRow): string {
  return buildJudgePrompt(row.snippet, row.language, {
    kind: "free-text",
    question: row.question,
    referenceAnswer: row.referenceAnswer,
    criteria: row.criteria,
    conceptTags: [],
    goal: row.goal,
    context: row.context,
  }, row.studentAnswer);
}

type Provider = "openai" | "anthropic" | "gemini" | "claude-cli";
const CLI_TIMEOUT_MS = 120_000;

function pickProvider(): { provider: Provider; apiKey: string } | null {
  // Only when asked for, because it uses the signed-in Claude plan instead of a key.
  if (process.env.EVAL_PROVIDER === "claude-cli") {
    return { provider: "claude-cli", apiKey: "" };
  }
  if (process.env.OPENAI_API_KEY) {
    return { provider: "openai", apiKey: process.env.OPENAI_API_KEY };
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return { provider: "anthropic", apiKey: process.env.ANTHROPIC_API_KEY };
  }
  if (process.env.GEMINI_API_KEY) {
    return { provider: "gemini", apiKey: process.env.GEMINI_API_KEY };
  }
  return null;
}

function defaultModel(provider: Provider): string {
  return resolveModel(provider, process.env.EVAL_JUDGE_MODEL ?? "");
}

function judgeConfigId(provider: Provider, model: string): string {
  return `${provider}|${model || "default"}|${PROMPT_VERSION}|${provider === "claude-cli" ? "default temperature" : "temp0"}`;
}

async function callJudge(
  provider: Provider,
  apiKey: string,
  model: string,
  prompt: string,
): Promise<string> {
  if (provider === "claude-cli") {
    return (await runCliPrompt(provider, prompt, model, CLI_TIMEOUT_MS)).text;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    if (provider === "openai") {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [{ role: "user", content: prompt }],
          max_tokens: 2048,
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${await res.text()}`);
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      return data.choices?.[0]?.message?.content ?? "";
    }
    if (provider === "anthropic") {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 2048,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}: ${await res.text()}`);
      const data = (await res.json()) as { content?: { type: string; text?: string }[] };
      return data.content?.find((b) => b.type === "text")?.text ?? "";
    }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        generationConfig: { temperature: 0, maxOutputTokens: 2048 },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  } finally {
    clearTimeout(timer);
  }
}

/** Set once the key has no quota left. The remaining rows are then skipped instead of sent. */
let quotaUsedUp = false;
const MAX_QUOTA_WAIT_MS = 30_000;

async function judgeRow(
  provider: Provider,
  apiKey: string,
  model: string,
  row: GoldRow,
): Promise<{ kind: "decided"; decision: "pass" | "fail"; raw: string } | { kind: "no_decision"; reason: string }> {
  if (quotaUsedUp) {
    return { kind: "no_decision", reason: "skipped: no quota left" };
  }
  const prompt = promptFor(row);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await callJudge(provider, apiKey, model, prompt);
      const parsed = parseJudgeVerdicts(raw, row.criteria);
      if (parsed) {
        const { outcome } = aggregate(row.criteria, parsed, NON_CRITICAL_PASS_FRACTION);
        return { kind: "decided", decision: outcome === "pass" ? "pass" : "fail", raw };
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      const limited = /HTTP 429|usage limit|rate limit/i.test(message);
      if (attempt === 1) {
        quotaUsedUp ||= limited;
        return {
          kind: "no_decision",
          reason: e instanceof Error ? e.message : "provider error",
        };
      }
      const asked = Number(/retry in ([\d.]+)s/i.exec(message)?.[1] ?? 0) * 1000;
      await new Promise((resolve) => setTimeout(resolve, limited ? Math.min(Math.max(asked, 5000), MAX_QUOTA_WAIT_MS) : 2000));
      continue;
    }
    if (attempt === 1) return { kind: "no_decision", reason: "unparseable after retry" };
  }
  return { kind: "no_decision", reason: "unparseable after retry" };
}

/** Runs a few rows at a time and keeps the results in row order. */
async function judgeAll<T>(rows: GoldRow[], run: (row: GoldRow) => Promise<T>): Promise<T[]> {
  const results: T[] = new Array(rows.length);
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (next < rows.length) {
      const index = next++;
      results[index] = await run(rows[index]!);
    }
  }));
  return results;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

async function main(): Promise<void> {
  const { rows, malformed } = loadGold();
  if (malformed.length > 0 && rows.length === 0) {
    console.error("Gold file has no valid rows.");
    process.exit(1);
  }
  printSchemaSummary(rows, malformed);

  const auth = pickProvider();
  if (!auth) {
    console.log(
      "No API key in env; ran dry-run schema validation only. Set an API key, or EVAL_PROVIDER=claude-cli, to run the judge live.",
    );
    process.exit(0);
  }

  const model = defaultModel(auth.provider);
  const configId = judgeConfigId(auth.provider, model);
  console.log(`judgeConfigId: ${configId} (parser: ${PARSER_VERSION})`);
  console.log("Running live judge...\n");

  console.log(`${pad("id", 34)} human  judge  match`);
  console.log("-".repeat(58));
  // Printed as they finish, so a run that is stopped early still shows what it learned.
  const results = await judgeAll(rows, async (row) => {
    const result = await judgeRow(auth.provider, auth.apiKey, model, row);
    if (result.kind === "no_decision") {
      console.log(`${pad(row.id, 34)} ${row.humanLabel.padEnd(6)} no_dec  ${result.reason.replace(/\s+/g, " ").slice(0, 400)}`);
    } else {
      console.log(`${pad(row.id, 34)} ${row.humanLabel.padEnd(6)} ${result.decision.padEnd(6)} ${result.decision === row.humanLabel ? "yes" : "NO"}`);
      if (result.decision !== row.humanLabel) {
        console.log("    " + result.raw.replace(/\s+/g, " ").slice(0, 500));
      }
    }
    return result;
  });

  console.log("\n=== Metrics (decided rows only) ===");
  console.log("false_pass is P(judge pass | human fail). false_fail is P(judge fail | human pass).");
  console.log("'assumed' is the rate mastery uses now, from src/memory/bkt.ts.\n");
  console.log(`${pad("goal", 12)} ${pad("false_pass", 16)} ${pad("assumed", 8)} ${pad("false_fail", 16)} ${pad("assumed", 8)} no_dec`);
  for (const goal of [...QUESTION_GOALS, undefined]) {
    const picked = rows.flatMap((row, index) => (goal === undefined || (row.goal ?? "trace") === goal ? [{ row, result: results[index]! }] : []));
    const rate = (label: "pass" | "fail") => {
      const labeled = picked.filter(({ row, result }) => row.humanLabel === label && result.kind === "decided");
      const wrong = labeled.filter(({ result }) => result.kind === "decided" && result.decision !== label).length;
      const few = goal !== undefined && labeled.length < ENOUGH_LABELS ? "*" : "";
      return labeled.length === 0 ? "-" : `${((wrong / labeled.length) * 100).toFixed(0)}% (${wrong}/${labeled.length})${few}`;
    };
    const assumed = goal === undefined ? undefined : graderErrors(goal);
    const undecided = picked.filter(({ result }) => result.kind === "no_decision").length;
    console.log(`${pad(goal ?? "all", 12)} ${pad(rate("fail"), 16)} ${pad(assumed ? `${assumed.falsePass * 100}%` : "", 8)} ${pad(rate("pass"), 16)} ${pad(assumed ? `${assumed.falseFail * 100}%` : "", 8)} ${undecided}/${picked.length}`);
  }
  console.log(`\n* fewer than ${ENOUGH_LABELS} labels: a warning sign, not a measurement.`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
