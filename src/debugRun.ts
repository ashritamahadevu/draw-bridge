import { Worker } from "node:worker_threads";
import type { Criterion, DebugCase } from "./types";

const CASE_TIMEOUT_MS = 800;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const JS = new Set(["javascript", "js", "mjs", "cjs", "jsx"]);
const TS = new Set(["typescript", "ts", "tsx", "mts", "cts"]);

type WorkerReply =
  | { ok: true; results: { id: string; passed: boolean; evidence: string }[] }
  | { ok: false; reason: string };

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

function sameValue(actual, expected) {
  if (Object.is(actual, expected)) return true;
  try { return JSON.stringify(actual) === JSON.stringify(expected); }
  catch { return false; }
}

function prepare(source) {
  return source.replace(/^\\s*export\\s+(?=function\\b|const\\b|class\\b|async\\b)/gm, "");
}

try {
  let source = prepare(workerData.source);
  if (workerData.strip) {
    source = require("node:module").stripTypeScriptTypes(source, { mode: "strip" });
  }
  const names = workerData.names;
  const body = source + "\\n;return {" + names.map((name) =>
    name + ": typeof " + name + " === \\"function\\" ? " + name + " : undefined"
  ).join(",") + "};";
  const script = new vm.Script("(function(){\\n" + body + "\\n})()", { timeout: ${CASE_TIMEOUT_MS} });
  const fns = script.runInNewContext({}, { timeout: ${CASE_TIMEOUT_MS} });
  const results = workerData.cases.map((item) => {
    const fn = fns && fns[item.fn];
    if (typeof fn !== "function") {
      return { id: item.id, passed: false, evidence: "The function was not found." };
    }
    try {
      const actual = fn(...item.args);
      if (actual instanceof Promise) {
        return { id: item.id, passed: false, evidence: "The call returned a promise." };
      }
      const passed = sameValue(actual, item.expected);
      return {
        id: item.id,
        passed,
        evidence: passed ? "" : "This call did not return the expected result.",
      };
    } catch {
      return { id: item.id, passed: false, evidence: "This call threw." };
    }
  });
  parentPort.postMessage({ ok: true, results });
} catch (err) {
  parentPort.postMessage({ ok: false, reason: err instanceof Error ? err.message : String(err) });
}
`;

export function canStripTypeScript(): boolean {
  try {
    const mod = require("node:module") as { stripTypeScriptTypes?: unknown };
    return typeof mod.stripTypeScriptTypes === "function";
  } catch {
    return false;
  }
}

export function canRunDebugLocally(language: string): boolean {
  const lang = language.trim().toLowerCase();
  if (JS.has(lang)) return true;
  return TS.has(lang) && canStripTypeScript();
}

function isJsonValue(value: unknown): boolean {
  if (value === undefined) return false;
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
}

/** Keep well-formed cases. Callers reject a debug question with fewer than two. */
export function parseDebugCases(raw: unknown): DebugCase[] {
  if (!Array.isArray(raw)) return [];
  const cases: DebugCase[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const fn = typeof obj.fn === "string" ? obj.fn.trim() : "";
    const explanation = typeof obj.explanation === "string" ? obj.explanation.trim() : "";
    if (!id || !IDENTIFIER.test(fn) || !explanation || !Array.isArray(obj.args)) continue;
    if (!obj.args.every(isJsonValue) || !isJsonValue(obj.expected)) continue;
    cases.push({ id, fn, args: obj.args, expected: obj.expected, explanation });
    if (cases.length === 4) break;
  }
  return cases;
}

export function criteriaFromCases(cases: DebugCase[], provided: Criterion[]): Criterion[] {
  return cases.map((item) => {
    const found = provided.find((criterion) => criterion.id === item.id);
    return found ?? { id: item.id, text: item.explanation, hint: item.explanation, critical: true };
  });
}

export type DebugRun =
  | { kind: "ran"; results: { id: string; passed: boolean; evidence: string }[] }
  | { kind: "unavailable" };

export function runDebugCases(source: string, language: string, cases: DebugCase[]): Promise<DebugRun> {
  if (!canRunDebugLocally(language) || cases.length === 0) {
    return Promise.resolve({ kind: "unavailable" });
  }
  const names = [...new Set(cases.map((item) => item.fn))];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: DebugRun) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let worker: Worker;
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: {
          source,
          strip: TS.has(language.trim().toLowerCase()),
          names,
          cases: cases.map((item) => ({ id: item.id, fn: item.fn, args: item.args, expected: item.expected })),
        },
        resourceLimits: { maxOldGenerationSizeMb: 32 },
      });
    } catch {
      finish({ kind: "unavailable" });
      return;
    }
    const timer = setTimeout(() => {
      void worker.terminate();
      finish({
        kind: "ran",
        results: cases.map((item) => ({ id: item.id, passed: false, evidence: "The code timed out." })),
      });
    }, CASE_TIMEOUT_MS + 400);
    worker.once("message", (message: WorkerReply) => {
      clearTimeout(timer);
      void worker.terminate();
      if (!message || message.ok !== true) {
        finish({
          kind: "ran",
          results: cases.map((item) => ({
            id: item.id,
            passed: false,
            evidence: "The code could not run.",
          })),
        });
        return;
      }
      finish({ kind: "ran", results: message.results });
    });
    worker.once("error", () => {
      clearTimeout(timer);
      void worker.terminate();
      finish({ kind: "unavailable" });
    });
  });
}

/** Drop cases the original snippet does not already satisfy. */
export async function retainSatisfiedCases(
  source: string,
  language: string,
  cases: DebugCase[],
): Promise<DebugCase[] | "unavailable"> {
  const run = await runDebugCases(source, language, cases);
  if (run.kind !== "ran") return "unavailable";
  const passed = new Set(run.results.filter((item) => item.passed).map((item) => item.id));
  return cases.filter((item) => passed.has(item.id));
}
