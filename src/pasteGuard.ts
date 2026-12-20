import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { lockDocument } from "./documentLock";
import { noteAccepted } from "./editorBaseline";
import {
  getCharThreshold,
  insertedRange,
  isEnabled,
  setBypassArmed,
  setQuizActive,
  state,
  withoutEditGuard,
} from "./state";
import { runPlannedGate } from "./plannedGate";
import { rememberAcceptedSnippet } from "./acceptedSnippets";

const BUILTIN_PASTE = "editor.action.clipboardPasteAction";

/**
 * Registers the guarded paste command bound to Ctrl+V / Cmd+V.
 *
 * Flow:
 *  1. Read the clipboard text.
 *  2. If the guard is disabled, a bypass is armed, or the text is below the
 *     character threshold, run the real paste (consuming any armed bypass).
 *  3. Otherwise paste, then lock the file until the check is answered,
 *     bypassed, or closed. A pass, bypass, or explanation keeps the paste.
 *     Closing or failing removes it.
 *
 * All real paste operations are wrapped so the edit guard ignores them.
 */
export function registerPasteGuard(context: vscode.ExtensionContext): void {
  const disposable = vscode.commands.registerCommand(
    "comprehensionGuard.paste",
    async () => {
      if (state.quizActive || state.processing) {
        vscode.window.setStatusBarMessage(
          "Comprehension Guard: finish the open quiz before pasting again.",
          3000,
        );
        return;
      }

      const editor = vscode.window.activeTextEditor;
      const selection = editor?.selection;
      const clipboardText = await vscode.env.clipboard.readText();

      if (
        !isEnabled() ||
        state.bypassArmed ||
        clipboardText.length < getCharThreshold()
      ) {
        if (state.bypassArmed) {
          setBypassArmed(false);
        }
        await performPaste();
        return;
      }

      if (!editor || !selection) {
        const passed = await runPlannedGate(
          context,
          clipboardText,
          editor?.document.languageId ?? "",
          { source: "paste", filePath: editor?.document.uri.fsPath, shape: "general", groupId: randomUUID() },
          clipboardText,
        );
        if (passed) {
          await performPaste();
        }
        return;
      }

      const before = editor.document.getText();
      let placed: vscode.Range | undefined;
      try {
        state.suppressEditGuard = true;
        state.processing = true;
        setQuizActive(true);
        placed = await insertSnippet(editor, clipboardText);
        state.suppressEditGuard = false;
        if (!placed) {
          state.processing = false;
          setQuizActive(false);
          return;
        }
        if (vscode.workspace.getConfiguration("editor").get<boolean>("formatOnPaste", false)) {
          state.suppressEditGuard = true;
          await vscode.commands.executeCommand("editor.action.formatDocument");
          state.suppressEditGuard = false;
        }
      } catch {
        state.suppressEditGuard = false;
        state.processing = false;
        setQuizActive(false);
        return;
      }
      const lock = lockDocument(editor.document, before);
      try {
        const passed = await runPlannedGate(
          context,
          clipboardText,
          editor.document.languageId,
          {
            source: "paste",
            shape: "general",
            groupId: randomUUID(),
            filePath: editor.document.uri.fsPath,
            editor,
            range: placed,
            lock,
          },
          editor.document.getText(),
        );
        if (passed) {
          lock.accept();
          rememberAcceptedSnippet(clipboardText);
        }
        lock.release();
        if (!passed && editor.document.getText(placed) === clipboardText) {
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
      }
    },
  );

  context.subscriptions.push(disposable);
}

/** Inserts the clipboard text and returns the range it occupies. */
async function insertSnippet(
  editor: vscode.TextEditor,
  text: string,
): Promise<vscode.Range | undefined> {
  const selections = editor.selections.length > 0 ? [...editor.selections] : [editor.selection];
  const ordered = selections.slice().sort((a, b) => {
    if (a.start.line !== b.start.line) {
      return b.start.line - a.start.line;
    }
    return b.start.character - a.start.character;
  });
  const work = new vscode.WorkspaceEdit();
  for (const selection of ordered) {
    work.replace(editor.document.uri, selection, text);
  }
  const applied = await vscode.workspace.applyEdit(work);
  if (!applied) {
    vscode.window.showWarningMessage(
      "Comprehension Guard: could not paste into the editor.",
    );
    return undefined;
  }
  return insertedRange(selections[0].start, text);
}

/** Runs the built-in paste while suppressing the edit guard. */
async function performPaste(): Promise<void> {
  await withoutEditGuard(async () => {
    await vscode.commands.executeCommand(BUILTIN_PASTE);
  });
}
