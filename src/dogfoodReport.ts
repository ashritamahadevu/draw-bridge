import { spawn } from "node:child_process";
import * as os from "node:os";
import * as vscode from "vscode";
import { resolveGuardHome } from "./agentProtocol";
import {
  DOGFOOD_REPO,
  dogfoodFilePath,
  ghIssueArgs,
  issueBody,
  issueTitle,
  loadDogfoodPacket,
  needsBrowserIssue,
  readDogfoodSettings,
  shouldRetryWithoutLabel,
  type DogfoodPacket,
  type DogfoodSnapshot,
} from "./dogfood";

function liveSnapshot(context: vscode.ExtensionContext): DogfoodSnapshot {
  const version = typeof context.extension.packageJSON.version === "string"
    ? context.extension.packageJSON.version
    : "unknown";
  return {
    extensionVersion: version,
    editor: vscode.env.appName,
    editorVersion: vscode.version,
    os: process.platform,
    settings: readDogfoodSettings(vscode.workspace.getConfiguration("comprehensionGuard")),
  };
}

function runGh(args: string[], body: string): Promise<{ code: number; stdout: string; stderr: string; missing: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { code: number; stdout: string; stderr: string; missing: boolean }): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("gh", args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve({ code: 1, stdout: "", stderr: "", missing: true });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let missing = false;
    timer = setTimeout(() => {
      child.kill();
      finish({ code: 1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: "timed out", missing: false });
    }, 20_000);
    child.on("error", (err: NodeJS.ErrnoException) => {
      missing = err.code === "ENOENT";
      finish({ code: 1, stdout: "", stderr: err.message, missing });
    });
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("close", (code) => {
      finish({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        missing,
      });
    });
    child.stdin?.write(body);
    child.stdin?.end();
  });
}

async function openInBrowser(title: string, body: string): Promise<void> {
  await vscode.env.clipboard.writeText(body);
  const url = "https://github.com/" + DOGFOOD_REPO + "/issues/new?title=" + encodeURIComponent(title);
  await vscode.env.openExternal(vscode.Uri.parse(url));
  void vscode.window.showInformationMessage(
    "Comprehension Guard: copied the report and opened GitHub. gh is not ready to file the issue.",
  );
}

export function registerDogfoodReport(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.commands.registerCommand("comprehensionGuard.reportProblem", async () => {
    const sentence = await vscode.window.showInputBox({
      prompt: "What went wrong?",
      placeHolder: "One sentence. Leave out source code.",
      ignoreFocusOut: true,
    });
    if (!sentence || !sentence.trim()) {
      return;
    }
    const live = liveSnapshot(context);
    const filePath = dogfoodFilePath(resolveGuardHome(process.env.COMPREHENSION_GUARD_HOME, os.homedir()));
    const saved = loadDogfoodPacket(filePath, live);
    const packet: DogfoodPacket = saved ?? { ...live, events: [] };
    const title = issueTitle(sentence);
    const body = issueBody(packet, sentence);
    const choice = await vscode.window.showInformationMessage(
      title,
      { modal: true, detail: body },
      "File on GitHub",
    );
    if (choice !== "File on GitHub") {
      return;
    }
    let result = await runGh(ghIssueArgs({ title, label: true }), body);
    if (result.missing || needsBrowserIssue(result.stderr, result.missing)) {
      await openInBrowser(title, body);
      return;
    }
    if (result.code !== 0 && shouldRetryWithoutLabel(result.stderr)) {
      result = await runGh(ghIssueArgs({ title, label: false }), body);
      if (result.code === 0) {
        void vscode.window.showInformationMessage(
          "Comprehension Guard: filed without the dogfood label because that label is missing. " + result.stdout.trim(),
        );
        return;
      }
    }
    if (result.code !== 0) {
      const reason = (result.stderr.trim() || "gh exited " + result.code).slice(0, 240);
      void vscode.window.showWarningMessage("Comprehension Guard: could not file the issue. " + reason);
      return;
    }
    void vscode.window.showInformationMessage("Comprehension Guard: issue filed. " + result.stdout.trim());
  }));
}
