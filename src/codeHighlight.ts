import * as vscode from "vscode";
import { unitLines } from "./unitRange";

/** Marks the lines a question is about. The caller disposes it once, when the check ends. */
export function highlightCode(editor: vscode.TextEditor, range: vscode.Range): vscode.Disposable {
  const decoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedTextBackground"),
    borderColor: new vscode.ThemeColor("diffEditor.insertedTextBorder"),
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  editor.setDecorations(decoration, [range]);
  return decoration;
}

/**
 * Opens a file beside the quiz, scrolls to the lines, and highlights them.
 * With no file open, the quiz takes the first column, and the code must not cover it.
 */
export async function showCode(
  filePath: string,
  startLine: number,
  endLine: number,
  quizColumn?: vscode.ViewColumn,
): Promise<vscode.Disposable> {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  const editor = await vscode.window.showTextDocument(document, {
    viewColumn: quizColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One,
    preview: false,
    preserveFocus: true,
  });
  const start = Math.min(Math.max(0, startLine - 1), document.lineCount - 1);
  const end = Math.min(Math.max(start, endLine - 1), document.lineCount - 1);
  const range = new vscode.Range(new vscode.Position(start, 0), document.lineAt(end).range.end);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  return highlightCode(editor, range);
}

/** The lines of one unit in the open document, even if the planned line numbers were counted on a snippet. */
export function rangeForUnit(
  document: vscode.TextDocument,
  code: string,
  startLine?: number,
  endLine?: number,
): vscode.Range | undefined {
  const lines = unitLines(document.getText(), code, startLine, endLine);
  if (!lines) {
    return undefined;
  }
  const start = Math.min(Math.max(0, lines.startLine - 1), document.lineCount - 1);
  const end = Math.min(Math.max(start, lines.endLine - 1), document.lineCount - 1);
  return new vscode.Range(new vscode.Position(start, 0), document.lineAt(end).range.end);
}
