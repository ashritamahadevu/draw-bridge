import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { analyzeFile } from "../sizing/analyze";
import { canonicalConcept } from "../sizing/concepts";
import type { UnitFact } from "../sizing/types";
import type { ReviewTarget } from "../types";

/**
 * Ties a spaced review to one function in one project, and finds that function again later.
 * The live file is the source of truth. A card keeps a location and a fingerprint, never code.
 */

/** Functions below this planner score are one-liners such as `__enter__`. */
export const MIN_REVIEW_VALUE = 1;

const TEST_DIRECTORY = /(^|\/)(tests?|__tests__|specs?)\//i;
const TEST_FILE = /(^|\/)(test_[^/]*|conftest|[^/]*(_test|\.test|\.spec))\.[a-z]+$/i;
const SOURCE_FILES = "**/*.{ts,tsx,js,jsx,py,go,java,rs,c,h,cpp,cs,rb,php}";
const SKIPPED_FOLDERS = "**/{node_modules,dist,out,build,venv,.venv,.git}/**";
const SEARCH_LIMIT = 400;

function sha(text: string, length = 32): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

/** Ignores trailing spaces and line endings, so saving a file does not look like a change. */
export function fingerprintOf(code: string): string {
  return sha(code.split(/\r?\n/).map((line) => line.trimEnd()).join("\n").trim());
}

export function labelOf(target: Pick<ReviewTarget, "unit" | "owner">): string {
  return target.owner ? target.owner + "." + target.unit : target.unit;
}

export function isTestPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return TEST_DIRECTORY.test(normalized) || TEST_FILE.test(normalized);
}

export function describeTarget(
  fact: UnitFact,
  project: { uri: string; name: string; root: string },
  filePath: string,
): ReviewTarget | undefined {
  const relative = path.relative(project.root, filePath).replace(/\\/g, "/");
  if (!relative || relative.startsWith("../") || path.isAbsolute(relative)) {
    return undefined;
  }
  return {
    cardId: sha([project.uri, relative, fact.owner ?? "", fact.unit].join("\0")),
    projectUri: project.uri,
    projectName: project.name,
    filePath: relative,
    unit: fact.unit,
    ...(fact.owner ? { owner: fact.owner } : {}),
    signature: fact.signature,
    fingerprint: fingerprintOf(fact.code),
    value: fact.formulaValue,
    concept: canonicalConcept(fact),
  };
}

/** Undefined for an untitled file, or a file outside every open project: there is nothing to go back to. */
export function targetFor(fact: UnitFact | undefined, filePath: string | undefined): ReviewTarget | undefined {
  if (!fact || !filePath || !path.isAbsolute(filePath)) {
    return undefined;
  }
  const folder = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(filePath));
  if (!folder) {
    return undefined;
  }
  return describeTarget(fact, { uri: folder.uri.toString(), name: folder.name, root: folder.uri.fsPath }, filePath);
}

/** Tests and one-liners are not worth a later review. A missed one-liner is. */
export function deservesCard(target: ReviewTarget, passed: boolean): boolean {
  if (isTestPath(target.filePath)) {
    return false;
  }
  return !passed || target.value >= MIN_REVIEW_VALUE;
}

export function openProject(target: Pick<ReviewTarget, "projectUri">): vscode.WorkspaceFolder | undefined {
  return (vscode.workspace.workspaceFolders ?? []).find((folder) => folder.uri.toString() === target.projectUri);
}

export function absolutePathOf(target: Pick<ReviewTarget, "projectUri" | "filePath">): string {
  const root = openProject(target)?.uri.fsPath ?? vscode.Uri.parse(target.projectUri).fsPath;
  return path.join(root, target.filePath);
}

function only<T>(items: T[]): T | undefined {
  return items.length === 1 ? items[0] : undefined;
}

/** The unit a card means, in a file that may have changed since. Undefined when that is a guess. */
export function matchUnit(units: readonly UnitFact[], target: ReviewTarget): UnitFact | undefined {
  const named = units.filter((unit) => unit.unit === target.unit);
  const owned = named.filter((unit) => (unit.owner ?? "") === (target.owner ?? ""));
  if (owned.length > 0) {
    return only(owned)
      ?? only(owned.filter((unit) => unit.signature === target.signature))
      ?? only(owned.filter((unit) => fingerprintOf(unit.code) === target.fingerprint));
  }
  return only(named.filter((unit) => unit.signature === target.signature));
}

export type Located =
  | {
      kind: "found";
      fact: UnitFact;
      /** Every unit in the same file, which shows how the function is used. */
      units: UnitFact[];
      target: ReviewTarget;
      absolutePath: string;
    }
  /** The function is no longer in the project. */
  | { kind: "gone" }
  /** The file could not be read well enough to say, so the card is left alone. */
  | { kind: "unknown" };

export async function locate(target: ReviewTarget): Promise<Located> {
  const folder = openProject(target);
  if (!folder) {
    return { kind: "unknown" };
  }
  const project = { uri: target.projectUri, name: folder.name, root: folder.uri.fsPath };
  const original = path.join(project.root, target.filePath);
  try {
    if (fs.existsSync(original)) {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(original));
      const text = document.getText();
      const analysis = await analyzeFile(original, text);
      const fact = matchUnit(analysis.units, target);
      if (fact) {
        return found(fact, analysis.units, project, original);
      }
      // The name is still there: a half-typed edit, or two functions that now look alike.
      if (analysis.language === null || mentions(text, target.unit)) {
        return { kind: "unknown" };
      }
    }
    return await searchProject(target, project, original);
  } catch {
    return { kind: "unknown" };
  }
}

type Project = { uri: string; name: string; root: string };

function found(fact: UnitFact, units: UnitFact[], project: Project, absolutePath: string): Located {
  const target = describeTarget(fact, project, absolutePath);
  return target ? { kind: "found", fact, units, target, absolutePath } : { kind: "unknown" };
}

function mentions(text: string, name: string): boolean {
  return new RegExp("(^|[^\\w$])" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "($|[^\\w$])").test(text);
}

/** A moved function counts only when exactly one other place has it. */
async function searchProject(target: ReviewTarget, project: Project, original: string): Promise<Located> {
  const files = await vscode.workspace.findFiles(
    new vscode.RelativePattern(project.root, SOURCE_FILES),
    SKIPPED_FOLDERS,
    SEARCH_LIMIT,
  );
  const matches: { fact: UnitFact; units: UnitFact[]; file: string }[] = [];
  for (const file of files) {
    if (file.fsPath === original) {
      continue;
    }
    let text = "";
    try {
      text = await fs.promises.readFile(file.fsPath, "utf8");
    } catch {
      continue;
    }
    if (!mentions(text, target.unit)) {
      continue;
    }
    const analysis = await analyzeFile(file.fsPath, text);
    for (const fact of analysis.units) {
      if (
        fact.unit === target.unit
        && (fact.owner ?? "") === (target.owner ?? "")
        && fact.signature === target.signature
      ) {
        matches.push({ fact, units: analysis.units, file: file.fsPath });
      }
    }
  }
  const match = only(matches);
  if (match) {
    return found(match.fact, match.units, project, match.file);
  }
  // Several candidates, or more files than were searched, is not proof that it is gone.
  return matches.length > 1 || files.length >= SEARCH_LIMIT ? { kind: "unknown" } : { kind: "gone" };
}
