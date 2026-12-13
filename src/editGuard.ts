import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { looksLikeAgentInvocation, normPath } from "./agentProtocol";
import { lockDocument } from "./documentLock";
import { noteAccepted } from "./editorBaseline";
import { isAgentClaimed, markEditorGate } from "./gateLock";
import {
  getCharThreshold,
  insertedRange,
  isEnabled,
  setBypassArmed,
  setQuizActive,
  state,
} from "./state";
import { beginQuestion, runComprehensionGate } from "./quiz";
import { InsertWindow, KEYSTROKE_MAX, STREAM_QUIET_MS, insertedSpans, quizSnippet } from "./insertWindow";
import { rememberAcceptedSnippet, wasJustAccepted } from "./acceptedSnippets";

const KEYSTROKE_MS = 750;
const windows = new InsertWindow(KEYSTROKE_MS, Date.now, STREAM_QUIET_MS);
const streamTimers = new Map<string, ReturnType<typeof setTimeout>>();
const deferred: { document: vscode.TextDocument; snippet: string }[] = [];

function documentKey(document: vscode.TextDocument): string {
  return document.uri.scheme === "file" ? normPath(document.uri.fsPath) : document.uri.toString();
}

/** True while streamed pieces are waiting for a quiet gap before the size check. */
export function hasOpenStream(fsPath: string): boolean {
  return windows.isStreamOpen(normPath(fsPath));
}

function clearStreamTimer(key: string): void {
  const timer = streamTimers.get(key);
  if (timer) clearTimeout(timer);
  streamTimers.delete(key);
}

function guardedScheme(scheme: string): boolean {
  return scheme === "file"
    || scheme === "untitled"
    || scheme === "vscode-notebook-cell"
    || scheme === "vscode-remote"
    || scheme === "vscode-vfs";
}

async function deleteSpan(
  document: vscode.TextDocument,
  start: number,
  end: number,
): Promise<void> {
  const range = new vscode.Range(document.positionAt(start), document.positionAt(end));
  state.suppressEditGuard = true;
  try {
    const work = new vscode.WorkspaceEdit();
    work.delete(document.uri, range);
    await vscode.workspace.applyEdit(work);
  } finally {
    state.suppressEditGuard = false;
  }
}
/**
 * Registers the inline-insertion guard.
 *
 * This catches code that never touches the clipboard -- Copilot/Cursor
 * completions, "apply" from an AI chat, snippet expansion, etc. -- by
 * listening for large single-shot insertions via
 * `workspace.onDidChangeTextDocument`.
 *
 * The inserted code stays visible during the quiz. It is removed only when
 * the student does not pass. Agent-hook writes are left to the agent guard
 * so the same edit is not quizzed twice.
 */
export function registerEditGuard(context: vscode.ExtensionContext): void {
  const disposable = vscode.workspace.onDidChangeTextDocument(async (event) => {
    if (state.suppressEditGuard || state.lockRestoring || !isEnabled()) {
      return;
    }

    if (!guardedScheme(event.document.uri.scheme)) {
      return;
    }

    // A reload from disk leaves a saved file clean. That is not an inline insertion.
    if (event.document.uri.scheme === "file" && !event.document.isDirty) {
      return;
    }

    const windowKey = documentKey(event.document);
    if (
      event.document.uri.scheme === "file" &&
      isAgentClaimed(event.document.uri.fsPath)
    ) {
      clearStreamTimer(windowKey);
      windows.clearStream(windowKey);
      return;
    }

    if (state.quizActive || state.processing) {
      const spans = insertedSpans(event.contentChanges.map((change) => ({
        rangeOffset: change.rangeOffset,
        rangeLength: change.rangeLength,
        text: change.text,
      })));
      const snippet = spans.map((span) => span.text).join("");
      if (snippet.length >= getCharThreshold()) {
        const last = spans[spans.length - 1];
        if (last) {
          await deleteSpan(event.document, last.start, last.end);
        }
        deferred.push({ document: event.document, snippet });
      }
      return;
    }

    const editor = vscode.window.visibleTextEditors.find(
      (item) => item.document === event.document,
    ) ?? vscode.window.activeTextEditor;
    if (!editor || event.document !== editor.document) {
      return;
    }

    const threshold = getCharThreshold();
    const spans = insertedSpans(event.contentChanges.map((change) => ({
      rangeOffset: change.rangeOffset,
      rangeLength: change.rangeLength,
      text: change.text,
    })));
    const inserted = spans.map((span) => span.text).join("");
    const bigChange = event.contentChanges.find((change) => change.text.length >= threshold);
    if (bigChange) {
      clearStreamTimer(windowKey);
      windows.clear(windowKey);
      const start = bigChange.range.start;
      await startInlineQuiz(context, editor, bigChange.text, insertedRange(start, bigChange.text));
      return;
    }
    if (!inserted) {
      return;
    }
    const start = spans[0]?.start ?? 0;
    if (inserted.length <= KEYSTROKE_MAX) {
      const accumulated = windows.addKeystroke(windowKey, inserted, start);
      const snippet = quizSnippet(accumulated, threshold);
      if (!snippet) return;
      const anchor = event.contentChanges[event.contentChanges.length - 1];
      await startInlineQuiz(
        context,
        editor,
        snippet,
        insertedRange(anchor?.range.start ?? new vscode.Position(0, 0), snippet),
      );
      return;
    }
    windows.addStream(windowKey, inserted, start);
    armStream(context, windowKey, event.document);
  });

  context.subscriptions.push(disposable);
}

function armStream(context: vscode.ExtensionContext, key: string, document: vscode.TextDocument): void {
  clearStreamTimer(key);
  streamTimers.set(key, setTimeout(() => {
    streamTimers.delete(key);
    void flushStream(context, key, document);
  }, STREAM_QUIET_MS));
}

async function flushStream(
  context: vscode.ExtensionContext,
  key: string,
  document: vscode.TextDocument,
): Promise<void> {
  const total = windows.stream(key);
  windows.clearStream(key);
  if (!total) return;
  if (document.uri.scheme === "file" && isAgentClaimed(document.uri.fsPath)) {
    return;
  }
  const snippet = quizSnippet(total, getCharThreshold());
  if (!snippet) {
    if (document.uri.scheme === "file") {
      noteAccepted(document.uri.fsPath, document.getText());
    }
    return;
  }
  if (state.quizActive || state.processing) return;
  const editor = vscode.window.visibleTextEditors.find((item) => item.document === document)
    ?? vscode.window.activeTextEditor;
  if (!editor || editor.document !== document) {
    if (document.uri.scheme === "file") noteAccepted(document.uri.fsPath, document.getText());
    return;
  }
  const full = document.getText();
  const at = full.slice(total.start, total.start + snippet.length) === snippet
    ? total.start
    : full.indexOf(snippet);
  const placed = at >= 0
    ? new vscode.Range(document.positionAt(at), document.positionAt(at + snippet.length))
    : insertedRange(new vscode.Position(0, 0), "");
  await startInlineQuiz(context, editor, snippet, placed);
}

async function startInlineQuiz(
  context: vscode.ExtensionContext,
  editor: vscode.TextEditor,
  snippet: string,
  placed: vscode.Range,
): Promise<void> {
  const windowKey = documentKey(editor.document);
  if (wasJustAccepted(snippet)) {
    windows.clear(windowKey);
    return;
  }
  if (state.bypassArmed) {
    setBypassArmed(false);
    windows.clear(windowKey);
    if (editor.document.uri.scheme === "file") {
      noteAccepted(editor.document.uri.fsPath, editor.document.getText());
    }
    return;
  }
  if (looksLikeAgentInvocation(snippet)) {
    if (editor.document.getText(placed) === snippet) {
      state.suppressEditGuard = true;
      await editor.edit((builder) => {
        builder.delete(placed);
      });
      state.suppressEditGuard = false;
    }
    windows.clear(windowKey);
    return;
  }
  if (editor.document.uri.scheme === "file") {
    markEditorGate(editor.document.uri.fsPath, snippet);
  }
  clearStreamTimer(windowKey);
  windows.clear(windowKey);
  setQuizActive(true);
  state.processing = true;
  const prepared = beginQuestion(
    context,
    snippet,
    editor.document.languageId,
    undefined,
    editor.document.uri.scheme === "file" ? editor.document.uri.fsPath : undefined,
  );
  const current = editor.document.getText();
  const startOffset = editor.document.offsetAt(placed.start);
  const endOffset = editor.document.offsetAt(placed.end);
  const before = current.slice(0, startOffset) + current.slice(endOffset);
  const lock = lockDocument(editor.document, before);
  try {
    const passed = await runComprehensionGate(
      snippet,
      context,
      editor.document.languageId,
      {
        source: "inline",
        shape: "general",
        groupId: randomUUID(),
        filePath: editor.document.uri.scheme === "file" ? editor.document.uri.fsPath : undefined,
        prepared,
        editor,
        range: placed,
      },
    );
    if (passed) {
      lock.accept();
      rememberAcceptedSnippet(snippet);
    }
    lock.release();
    if (!passed && editor.document.getText(placed) === snippet) {
      state.suppressEditGuard = true;
      await editor.edit((builder) => {
        builder.delete(placed);
      });
      state.suppressEditGuard = false;
    }
  } finally {
    lock.release();
    if (editor.document.uri.scheme === "file") {
      try {
        noteAccepted(editor.document.uri.fsPath, editor.document.getText());
      } catch {
        // The editor can close while the quiz is open.
      }
    }
    state.processing = false;
    state.suppressEditGuard = false;
    setQuizActive(false);
    await quizDeferred(context);
  }
}

async function quizDeferred(context: vscode.ExtensionContext): Promise<void> {
  const next = deferred.shift();
  if (!next) {
    return;
  }
  setQuizActive(true);
  state.processing = true;
  try {
    const passed = await runComprehensionGate(
      next.snippet,
      context,
      next.document.languageId,
      {
        source: "inline",
        shape: "general",
        groupId: randomUUID(),
        filePath: next.document.uri.scheme === "file" ? next.document.uri.fsPath : undefined,
      },
    );
    if (passed) {
      const end = next.document.lineAt(Math.max(0, next.document.lineCount - 1)).range.end;
      const work = new vscode.WorkspaceEdit();
      work.insert(next.document.uri, end, next.snippet);
      state.suppressEditGuard = true;
      await vscode.workspace.applyEdit(work);
      rememberAcceptedSnippet(next.snippet);
    }
  } finally {
    state.suppressEditGuard = false;
    state.processing = false;
    setQuizActive(false);
    if (deferred.length > 0) {
      await quizDeferred(context);
    }
  }
}
