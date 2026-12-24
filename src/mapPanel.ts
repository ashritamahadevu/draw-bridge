import * as vscode from "vscode";
import { getCards, getFileKnowledge, getMastery } from "./memory/remember";
import { absolutePathOf } from "./memory/reviewTarget";
import { fileUnderstanding } from "./memory/understanding";
import type { RecallCard } from "./types";

/** Windows paths differ in drive-letter case depending on who reports them. */
function fileKey(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function showUnderstandingMap(): void {
  const panel = vscode.window.createWebviewPanel(
    "comprehensionGuard.map",
    "Understanding map",
    vscode.ViewColumn.Active,
    { enableScripts: false },
  );
  panel.webview.html = "<html><body><p>Open this from the extension command so it can read your progress.</p></body></html>";
}

export function showUnderstandingMapFor(context: vscode.ExtensionContext): void {
  const byFile = new Map<string, RecallCard[]>();
  for (const card of getCards(context)) {
    if (!card.target || card.retired) continue;
    const key = fileKey(absolutePathOf(card.target));
    byFile.set(key, [...(byFile.get(key) ?? []), card]);
  }
  const rows = fileUnderstanding(
    getFileKnowledge(context),
    getMastery(context),
    (file) => byFile.get(fileKey(file.path)) ?? [],
    Date.now(),
  );
  const panel = vscode.window.createWebviewPanel(
    "comprehensionGuard.map",
    "Understanding map",
    vscode.ViewColumn.Beside,
    { enableScripts: false },
  );
  const items = rows.map((row) => {
    const mark = row.status === "understood" ? "understood" : row.status === "skipped" ? "skipped" : row.status;
    return "<li><code>" + escapeHtml(row.path) + "</code> " + mark +
      (row.core ? " core" : "") +
      (row.complexity ? " complexity " + row.complexity : "") +
      "</li>";
  }).join("");
  panel.webview.html = "<html><body style=\"font-family:sans-serif;padding:16px\"><h2>Understanding map</h2><ul>" +
    (items || "<li>No files recorded yet.</li>") + "</ul></body></html>";
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
}
