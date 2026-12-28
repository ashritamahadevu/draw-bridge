import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { checkShapeFor, planForEdits, questionFocus, reviewTargets } from "./heldReview";
import { readLearnerPreferences, saveCheckPreset } from "./learnerPrefs";
import { targetFor } from "./memory/reviewTarget";
import { chooseCheckPreset } from "./quizPanel";
import { rangeForUnit } from "./codeHighlight";
import { beginQuestion, runComprehensionGate, type GateMeta } from "./quiz";

const LANGUAGE_EXT: Record<string, string> = {
  javascript: ".js",
  javascriptreact: ".jsx",
  typescript: ".ts",
  typescriptreact: ".tsx",
  python: ".py",
  c: ".c",
  cpp: ".cpp",
  go: ".go",
  rust: ".rs",
  java: ".java",
  csharp: ".cs",
  ruby: ".rb",
  php: ".php",
};

function analysisPath(filePath: string | undefined, language: string): string {
  if (filePath && /\.[A-Za-z0-9]+$/.test(filePath)) {
    return filePath;
  }
  return (filePath || "untitled") + (LANGUAGE_EXT[language] ?? ".txt");
}

function unitRange(editor: vscode.TextEditor, startLine: number | undefined, endLine: number | undefined): vscode.Range | undefined {
  if (!startLine || startLine < 1) {
    return undefined;
  }
  const last = Math.max(startLine, endLine ?? startLine);
  const start = Math.min(startLine, editor.document.lineCount) - 1;
  const end = Math.min(last, editor.document.lineCount) - 1;
  return new vscode.Range(start, 0, end, editor.document.lineAt(end).text.length);
}

/**
 * Ask the same tree-sitter plan an agent edit uses.
 * Each planned unit gets the question type the preset chose, and the model writes that question.
 * If tree-sitter finds nothing to ask, the whole snippet is one question in the saved grading mode.
 */
export async function runPlannedGate(
  context: vscode.ExtensionContext,
  snippet: string,
  language: string,
  meta: GateMeta,
  source: string,
): Promise<boolean> {
  const filePath = analysisPath(meta.filePath, language);
  const chosen = await chooseCheckPreset(context.extensionUri, readLearnerPreferences(context).preset);
  if (!chosen) {
    return false;
  }
  await saveCheckPreset(chosen);
  const prefs = readLearnerPreferences(context);
  let chunks: Awaited<ReturnType<typeof planForEdits>>["chunks"] = [];
  try {
    const planned = await planForEdits([{
      agent: meta.source ?? "paste",
      filePath,
      snippet,
      hunks: [],
      next: source.trim() ? source : snippet,
    }], prefs);
    chunks = planned.chunks;
  } catch {
    chunks = [];
  }
  const shape = checkShapeFor(prefs);
  const targets = reviewTargets(chunks, { code: snippet, filePath });
  const groupId = meta.groupId ?? randomUUID();
  const questions = targets.map((target) =>
    beginQuestion({ context, snippet: target.code, language, ...questionFocus(target, prefs) }),
  );
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    if (targets.length > 1) {
      void vscode.window.setStatusBarMessage(
        `Comprehension Guard: question ${index + 1} of ${targets.length}.`,
        4000,
      );
    }
    const range = meta.editor
      ? rangeForUnit(meta.editor.document, target.code, target.startLine, target.endLine)
        ?? unitRange(meta.editor, target.startLine, target.endLine)
        ?? meta.range
      : meta.range;
    const passed = await runComprehensionGate(target.code, context, language, {
      ...meta,
      filePath: target.filePath,
      prepared: questions[index],
      shape: shape === "chunks" ? "chunk" : "general",
      groupId,
      topic: chunks[index]?.unit ?? meta.topic,
      target: targetFor(chunks[index]?.fact, meta.filePath),
      range,
      progress: { index: index + 1, total: targets.length },
    });
    if (!passed) {
      return false;
    }
  }
  return targets.length > 0;
}
