import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { logLine } from "./llm";
import { quizAlertText, startQuizAlert } from "./quizAlert";
import { clearToast, flashTaskbar, showToast, toastXml } from "./windowsToast";

/** Path of the link that a notification opens. */
export const OPEN_QUIZ_PATH = "quiz";

let hostAppId: string | undefined;

/**
 * Sends a desktop notification when a check opens while this window is in the background.
 * Flashes the taskbar button instead when Windows notifications are turned off.
 */
export function alertQuizWaiting(context: vscode.ExtensionContext, filePaths: string[]): vscode.Disposable {
  const enabled = vscode.workspace.getConfiguration("comprehensionGuard").get<boolean>("quizNotifications", true);
  if (!enabled || process.platform !== "win32" || vscode.env.remoteName || filePaths.length === 0) {
    return { dispose: () => undefined };
  }
  const appId = editorAppId();
  let shown = false;
  // One at a time, so clearing cannot overtake a notification that is still being sent.
  let last: Promise<void> = Promise.resolve();
  const run = (task: () => Promise<void>): void => {
    last = last.then(task).catch((err: unknown) => {
      logLine("Quiz notification failed: " + (err instanceof Error ? err.message : String(err)));
    });
  };
  return startQuizAlert({
    isFocused: () => vscode.window.state.focused,
    onFocusChange: (listener) => vscode.window.onDidChangeWindowState((state) => listener(state.focused)),
    show: (reminder) => run(async () => {
      const { title, body } = quizAlertText(filePaths, vscode.env.appName, reminder);
      // asExternalUri adds this window's id, so the click opens the window that holds the quiz.
      const uri = await vscode.env.asExternalUri(
        vscode.Uri.parse(`${vscode.env.uriScheme}://${context.extension.id}/${OPEN_QUIZ_PATH}`),
      );
      const label = reminder ? "Quiz reminder: " : "Quiz notification: ";
      if (await showToast(appId, toastXml(title, body, uri.toString(true)))) {
        shown = true;
        logLine(label + "sent.");
        return;
      }
      // The extension host's parent is the process that owns the editor windows.
      await flashTaskbar(process.ppid, vscode.workspace.name ?? "");
      logLine(label + "Windows notifications are off, so the taskbar button flashed instead.");
    }),
    clear: () => run(async () => {
      if (shown) {
        await clearToast(appId);
      }
    }),
  });
}

function editorAppId(): string {
  if (hostAppId === undefined) {
    try {
      const product = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, "product.json"), "utf8")) as {
        win32AppUserModelId?: unknown;
      };
      hostAppId = typeof product.win32AppUserModelId === "string" ? product.win32AppUserModelId : "";
    } catch {
      hostAppId = "";
    }
  }
  return hostAppId;
}
