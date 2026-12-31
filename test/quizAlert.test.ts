import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { codexHookCommand, hookCommand, planHookInstall } from "../src/agentProtocol";
import { quizAlertText, startQuizAlert } from "../src/quizAlert";
import { toastXml } from "../src/windowsToast";

function host(focused: boolean) {
  const calls: string[] = [];
  let listener: ((focused: boolean) => void) | undefined;
  return {
    calls,
    focus: (value: boolean) => listener?.(value),
    listening: () => listener !== undefined,
    api: {
      isFocused: () => focused,
      onFocusChange: (next: (focused: boolean) => void) => {
        listener = next;
        return { dispose: () => { listener = undefined; } };
      },
      show: (reminder: boolean) => { calls.push(reminder ? "reminder" : "show"); },
      clear: () => { calls.push("clear"); },
    },
  };
}

test("no notification when the editor is already in front", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = host(true);
  const alert = startQuizAlert(h.api, 1000);
  t.mock.timers.tick(5000);
  alert.dispose();
  assert.deepEqual(h.calls, []);
});

test("one notification, then one reminder, then nothing more", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = host(false);
  const alert = startQuizAlert(h.api, 1000);
  assert.deepEqual(h.calls, ["show"]);
  t.mock.timers.tick(10_000);
  assert.deepEqual(h.calls, ["show", "reminder"]);
  alert.dispose();
  alert.dispose();
  assert.deepEqual(h.calls, ["show", "reminder", "clear"]);
  assert.equal(h.listening(), false);
});

test("coming back to the editor cancels the reminder and clears the notification", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = host(false);
  startQuizAlert(h.api, 1000);
  h.focus(false);
  assert.deepEqual(h.calls, ["show"]);
  h.focus(true);
  t.mock.timers.tick(5000);
  assert.deepEqual(h.calls, ["show", "clear"]);
});

test("a check that finishes before the minute is up sends no reminder", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = host(false);
  startQuizAlert(h.api, 1000).dispose();
  t.mock.timers.tick(5000);
  assert.deepEqual(h.calls, ["show", "clear"]);
});

test("text names files without their folders", () => {
  assert.equal(
    quizAlertText(["C:\\Users\\me\\secret\\auth.ts"], "Cursor", false).body,
    "Your coding agent changed auth.ts. Answer in Cursor to keep the code.",
  );
  assert.match(quizAlertText(["/a/one.ts", "/a/two.ts", "/a/two.ts"], "Cursor", true).body, /changed one\.ts and 1 more\./);
});

test("toast XML escapes file names and the link", () => {
  const xml = toastXml("a", `x"<b>&'.ts\u0007`, "vscode://p.e/quiz?windowId=3&x=1");
  assert.ok(xml.includes("x&quot;&lt;b&gt;&amp;'.ts</text>"));
  assert.ok(xml.includes('launch="vscode://p.e/quiz?windowId=3&amp;x=1"'));
});

type Hook = { command: string; statusMessage?: string; async?: boolean };
const install = (codex: unknown, claude: unknown, upgradeOnly: boolean, platform?: NodeJS.Platform) => planHookInstall({
  homeDir: "/home/me",
  nodePath: "/usr/bin/node",
  scriptSource: "notify",
  pauseSource: "pause",
  claude: claude ? { kind: "ok", value: claude } : { kind: "missing" },
  codex: codex ? { kind: "ok", value: codex } : { kind: "missing" },
  cursor: { kind: "missing" },
  upgradeOnly,
  platform,
});
const written = (plan: ReturnType<typeof install>, folder: string) => {
  const write = plan.writes.find((item) => item.path.includes(folder) && item.contents.startsWith("{"));
  return write ? JSON.parse(write.contents) as { hooks: Record<string, { hooks: Hook[] }[]> } : undefined;
};
const pauseHooks = (config: ReturnType<typeof written>) =>
  (config?.hooks.PreToolUse ?? []).flatMap((group) => group.hooks).filter((hook) => hook.command.includes("pause.js"));

test("Claude Code and Codex show the waiting message on the pause hook only", () => {
  const plan = install(undefined, undefined, false);
  for (const folder of [".claude", ".codex"]) {
    const config = written(plan, folder);
    assert.match(pauseHooks(config)[0]?.statusMessage ?? "", /quiz is open/);
    const others = Object.values(config!.hooks).flat().flatMap((group) => group.hooks).filter((hook) => !hook.command.includes("pause.js"));
    assert.ok(others.length > 0 && others.every((hook) => hook.statusMessage === undefined));
  }
});

test("an automatic upgrade repairs a Codex hook that PowerShell could not start or that Codex skips, once", () => {
  // Older versions wrote the quoted form on every platform.
  const broken = written(install(undefined, undefined, false, "linux"), ".codex");
  const claude = written(install(undefined, undefined, false, "win32"), ".claude");
  assert.ok(pauseHooks(broken)[0].command.startsWith('"/usr/bin/node" '));
  broken!.hooks.PostToolUse[0].hooks[0].async = true;
  const skipped = written(install(broken, claude, true, "linux"), ".codex");
  assert.equal(skipped!.hooks.PostToolUse[0].hooks[0].async, undefined);
  const plan = install(broken, claude, true, "win32");
  assert.deepEqual(plan.installed, ["Codex"]);
  const repaired = written(plan, ".codex");
  const hooks = Object.values(repaired!.hooks).flat().flatMap((group) => group.hooks);
  assert.equal(hooks.length, 3);
  assert.ok(hooks.every((hook) => hook.async === undefined));
  assert.ok(hooks.every((hook) => hook.command.startsWith("& '/usr/bin/node' '")));
  assert.match(pauseHooks(repaired)[0].statusMessage ?? "", /quiz is open/);
  assert.deepEqual(install(repaired, claude, true, "win32").installed, []);
});

test("PowerShell starts the Codex hook when the paths have spaces, quotes, and dollar signs", { skip: process.platform !== "win32" }, () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codex-hook-")), "it's $HOME me");
  try {
    fs.mkdirSync(dir);
    const script = path.join(dir, "pause.js");
    fs.writeFileSync(script, "process.stdin.pipe(process.stdout)");
    const run = (command: string) => spawnSync("powershell.exe", ["-NoProfile", "-Command", command], { input: "caf\u00e9", encoding: "utf8" });
    assert.equal(run(codexHookCommand(process.execPath, script)).stdout, "caf\u00e9");
    assert.notEqual(run(hookCommand(process.execPath, script)).status, 0, "the older form should not start");
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test("an automatic upgrade adds the message to Claude Code and leaves a trusted Codex hook alone", () => {
  const first = install(undefined, undefined, false);
  const strip = (config: ReturnType<typeof written>) => {
    for (const hook of pauseHooks(config)) {
      delete hook.statusMessage;
    }
    return config;
  };
  const plan = install(strip(written(first, ".codex")), strip(written(first, ".claude")), true);
  assert.deepEqual(plan.installed, ["Claude Code"]);
  assert.deepEqual(plan.unchanged, ["Codex"]);
  assert.equal(pauseHooks(written(plan, ".claude")).length, 1);
  // A Codex hook that already has the message keeps it.
  assert.deepEqual(install(written(first, ".codex"), written(first, ".claude"), true).unchanged, ["Claude Code", "Codex"]);
});
