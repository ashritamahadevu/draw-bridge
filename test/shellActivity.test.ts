import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { beforeEach } from "node:test";
import { editsFromHookEnvelope, planHookInstall, prepareHeldEdit, withBaseline } from "../src/agentProtocol";
import {
  acceptedText,
  baselineOf,
  forgetFile,
  isKnownText,
  markListingComplete,
  noteAccepted,
  noteExisting,
  resetBaselines,
} from "../src/editorBaseline";
import { collapseEdits } from "../src/heldReview";
import { SHELL_GRACE_MS, SHELL_MAX_MS, ShellActivity, shellSignal, shellTouchesWorkspace } from "../src/shellActivity";
import { recordWorkspaceFiles } from "../src/workspaceScan";

const root = path.resolve("/work/app");
const CODE = "export function added() { return 1; }\n".repeat(8);

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-shell-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

beforeEach(() => resetBaselines());

// --- Which commands are running

function clock(): { shells: ShellActivity; pass: (ms: number) => void } {
  let now = 1_000_000;
  return { shells: new ShellActivity(() => now), pass: (ms) => (now += ms) };
}

function bash(event: string, extra: Record<string, unknown> = {}) {
  const signal = shellSignal({
    payload: { hook_event_name: event, tool_name: "Bash", tool_use_id: "t1", session_id: "s1", cwd: root, ...extra },
  });
  assert.ok(signal);
  return signal;
}

test("a command stays active until it ends, however long it runs", () => {
  const { shells, pass } = clock();
  shells.note(bash("PreToolUse"));
  pass(5 * 60_000);
  assert.equal(shells.active(), true);
  assert.equal(shells.running(), true);
  shells.note(bash("PostToolUse"));
  assert.equal(shells.running(), false);
  assert.equal(shells.active(), true, "late file events still count");
  pass(SHELL_GRACE_MS + 1);
  assert.equal(shells.active(), false);
});

test("a failed command ends, and parallel commands are tracked apart", () => {
  const { shells, pass } = clock();
  shells.note(bash("PreToolUse"));
  shells.note(bash("PreToolUse", { tool_use_id: "t2" }));
  shells.note(bash("PostToolUseFailure"));
  pass(SHELL_GRACE_MS + 1);
  assert.equal(shells.active(), true);
  shells.note(bash("PostToolUse", { tool_use_id: "t2" }));
  pass(SHELL_GRACE_MS + 1);
  assert.equal(shells.active(), false);
});

test("a background command stays active after its tool call returns, without delaying checks", () => {
  const { shells, pass } = clock();
  shells.note(bash("PostToolUse", { tool_input: { run_in_background: true } }));
  pass(60_000);
  assert.equal(shells.active(), true);
  assert.equal(shells.running(), false);
});

test("a lost end signal expires, and another project's command gets the short window only", () => {
  const { shells, pass } = clock();
  shells.note(bash("PreToolUse"));
  pass(SHELL_MAX_MS + 1);
  assert.equal(shells.active(), false);
  shells.note(bash("PreToolUse"), false);
  assert.equal(shells.active(), true);
  assert.equal(shells.running(), false);
  pass(SHELL_GRACE_MS + 1);
  assert.equal(shells.active(), false);
});

test("Cursor and Antigravity commands are recognized, and file tools are not", () => {
  const cursor = shellSignal({
    kind: "pause",
    payload: { hook_event_name: "preToolUse", tool_name: "Shell", tool_use_id: "c1", workspace_roots: [root] },
  });
  assert.deepEqual([cursor?.phase, cursor?.id], ["start", "c1"]);
  const antigravity = shellSignal({
    payload: { hookEventName: "PostToolUse", toolCall: { id: "a1", name: "run_command", args: { IsDaemon: true } } },
  });
  assert.deepEqual([antigravity?.phase, antigravity?.id, antigravity?.background], ["end", "a1", true]);
  assert.equal(shellSignal({ payload: { hook_event_name: "PostToolUse", tool_name: "Write" } }), undefined);
});

test("a command belongs to the workspace from inside it, above it, or when it does not say", () => {
  const from = (cwd: string) => shellTouchesWorkspace(bash("PreToolUse", { cwd }), [root]);
  assert.equal(from(path.join(root, "src")), true);
  assert.equal(from(path.dirname(root)), true);
  assert.equal(from(""), true);
  assert.equal(from(path.resolve("/work/other")), false);
});

// --- What was on disk before

test("the scan records file types and folders the old list skipped", async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, "deep", "er"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
  const kept = ["a.mjs", "b.kt", "c.vue", path.join("deep", "er", "d.sql")];
  for (const name of kept) fs.writeFileSync(path.join(dir, name), "text of " + name);
  fs.writeFileSync(path.join(dir, "node_modules", "x", "e.js"), "dependency");
  fs.writeFileSync(path.join(dir, "big.js"), "x".repeat(400_001));
  assert.equal(await recordWorkspaceFiles(dir), true);
  markListingComplete();
  for (const name of kept) assert.equal(acceptedText(path.join(dir, name)), "text of " + name);
  assert.equal(acceptedText(path.join(dir, "node_modules", "x", "e.js")), undefined);
  assert.equal(baselineOf(path.join(dir, "big.js")).kind, "unknown", "an existing file is never treated as new");
  assert.equal(baselineOf(path.join(dir, "fresh.js")).kind, "new");
});

test("a partial scan never calls a file new, and does not replace a newer copy", async (t) => {
  const dir = tempDir(t);
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(dir, `f${i}.js`), "old");
  assert.equal(await recordWorkspaceFiles(dir, { maxFiles: 3, maxTotalChars: 1000 }), false);
  assert.equal(baselineOf(path.join(dir, "whatever.js")).kind, "unknown");
  noteAccepted(path.join(dir, "f0.js"), "newer");
  assert.equal(await recordWorkspaceFiles(dir), true);
  assert.equal(acceptedText(path.join(dir, "f0.js")), "newer");
});

test("a removed file can be new again, and moved text is recognized", () => {
  const file = path.join(root, "a.js");
  markListingComplete();
  noteExisting(file);
  assert.equal(baselineOf(file).kind, "unknown");
  forgetFile(file);
  assert.equal(baselineOf(file).kind, "new");
  noteAccepted(file, CODE);
  assert.equal(isKnownText(CODE), true);
  assert.equal(isKnownText(CODE + "x"), false);
});

test("a file that existed before the first write is not marked created by a later one", () => {
  const base = { agent: "disk", filePath: path.join(root, "a.js"), snippet: CODE, hunks: [] };
  const [edit] = collapseEdits([
    { ...base, restore: { previous: "original", next: CODE }, next: CODE },
    { ...base, created: true, next: CODE + "2" },
  ]);
  assert.ok(!edit.created);
  assert.equal(edit.restore?.previous, "original");
});

// --- Undo when the watcher saw the edit first

test("an edit the watcher already recorded is still undone from its hunks", () => {
  const before = "const a = 1;\n";
  const after = before + CODE;
  const edit = { agent: "antigravity", filePath: path.join(root, "a.js"), snippet: after, hunks: [{ oldText: before, newText: after }] };
  assert.equal(prepareHeldEdit(edit, after, after).restore?.previous, before);
});

// --- Antigravity file tools

function antigravity(event: string, name: string, args: Record<string, unknown>) {
  return { hookEventName: event, cwd: root, toolCall: { id: "call-1", name, args } };
}

test("Antigravity's current and older tool names both become edits", () => {
  const file = path.join(root, "a.js");
  const one = (name: string, args: Record<string, unknown>) =>
    editsFromHookEnvelope({ payload: antigravity("PostToolUse", name, args) }, { readFile: () => "whole file" })[0];
  assert.equal(one("write_file", { Path: file, Content: CODE }).next, CODE);
  assert.equal(one("write_to_file", { TargetFile: file, CodeContent: CODE }).next, CODE);
  assert.equal(one("write_file", { Path: file, Content: "tail", Append: true }).next, "whole file");
  assert.deepEqual(one("edit_file", { Path: file, Target: "a", Replacement: CODE }).hunks, [
    { oldText: "a", newText: CODE, replaceAll: false },
  ]);
});

// --- The real notifier script

const NOTIFY = path.resolve("hook", "notify.js");

function notify(home: string, payload: unknown): void {
  const run = spawnSync(process.execPath, [NOTIFY], {
    input: JSON.stringify(payload),
    env: { ...process.env, COMPREHENSION_GUARD_HOME: home },
    encoding: "utf8",
  });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, "");
}

/** With no editor listening, each event is left in the inbox. */
function inbox(home: string): Record<string, any>[] {
  const dir = path.join(home, ".comprehension-guard", "inbox");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
}

test("the notifier copies an Antigravity file before the edit and marks a new one", (t) => {
  const home = tempDir(t);
  const existing = path.join(home, "old.js");
  const fresh = path.join(home, "new.js");
  fs.writeFileSync(existing, "before\n");
  for (const file of [existing, fresh]) notify(home, antigravity("PreToolUse", "write_file", { Path: file, Content: CODE }));
  for (const file of [existing, fresh]) {
    fs.writeFileSync(file, CODE);
    notify(home, antigravity("PostToolUse", "write_file", { Path: file, Content: CODE }));
  }
  const edits = inbox(home).flatMap((event) => editsFromHookEnvelope(event));
  const old = edits.find((edit) => edit.filePath === existing);
  const added = edits.find((edit) => edit.filePath === fresh);
  assert.equal(old?.restore?.previous, "before\n");
  assert.ok(!old?.created);
  assert.equal(added?.created, true);
  assert.equal(added && withBaseline(added, CODE).snippet, CODE, "the watcher's copy of a new file is not its baseline");
});

test("a new-file mark left by one tool call is not used by another", (t) => {
  const home = tempDir(t);
  const file = path.join(home, "a.js");
  const write = { tool_name: "Write", tool_input: { file_path: file, content: CODE } };
  notify(home, { ...write, hook_event_name: "PreToolUse", tool_use_id: "denied" });
  fs.writeFileSync(file, "the user wrote this\n");
  notify(home, { hook_event_name: "afterFileEdit", file_path: file, edits: [{ old_string: "", new_string: CODE }] });
  assert.deepEqual(inbox(home)[0].created, []);
});

test("command events carry ids but not the command or its output", (t) => {
  const home = tempDir(t);
  const base = { tool_name: "Bash", tool_use_id: "t9", session_id: "s9", cwd: home, tool_input: { command: "echo secret-in" } };
  notify(home, { ...base, hook_event_name: "PreToolUse" });
  notify(home, { ...base, hook_event_name: "PostToolUseFailure", error: "secret-out" });
  const events = inbox(home);
  assert.deepEqual(events.map((event) => shellSignal(event)?.phase), ["start", "end"]);
  assert.deepEqual(events.map((event) => shellSignal(event)?.id), ["t9", "t9"]);
  assert.equal(JSON.stringify(events).includes("secret"), false);
});

test("a failed file edit raises nothing", (t) => {
  const home = tempDir(t);
  notify(home, { hook_event_name: "PostToolUseFailure", tool_name: "Write", tool_input: { file_path: path.join(home, "a.js"), content: CODE } });
  assert.deepEqual(inbox(home), []);
});

// --- Installing the hooks

const home = path.resolve("/home/student");
const missing = { kind: "missing" as const };
const sources = { homeDir: home, nodePath: "node", scriptSource: "//n", pauseSource: "//p" };

function config(plan: ReturnType<typeof planHookInstall>, ...parts: string[]): any {
  const write = plan.writes.find((item) => item.path === path.join(home, ...parts));
  return write && JSON.parse(write.contents);
}

test("Claude, Cursor and Antigravity get hooks for commands", () => {
  const plan = planHookInstall({ ...sources, claude: missing, codex: missing, cursor: missing });
  assert.equal(config(plan, ".claude", "settings.json").hooks.PostToolUseFailure[0].matcher, "Bash|PowerShell");
  const cursor = config(plan, ".cursor", "hooks.json").hooks;
  for (const event of ["postToolUse", "postToolUseFailure"]) {
    assert.equal(cursor[event][0].matcher, "Shell");
    assert.match(cursor[event][0].command, /notify\.js/);
  }
  const block = config(plan, ".gemini", "config", "hooks.json")["comprehension-guard"];
  for (const tool of ["run_command", "write_file", "edit_file", "write_to_file"]) {
    assert.match(tool, new RegExp(`^(?:${block.PostToolUse[0].matcher})$`));
  }
});

test("an upgrade refreshes our old hooks, keeps others, and adds no new agent", () => {
  const notifier = `"node" "${path.join(home, ".comprehension-guard", "notify.js")}"`;
  const cursor = { version: 1, hooks: { afterFileEdit: [{ command: notifier }], stop: [{ command: "mine.sh" }] } };
  const plan = planHookInstall({
    ...sources,
    upgradeOnly: true,
    claude: { kind: "ok", value: { model: "opus" } },
    codex: missing,
    cursor: { kind: "ok", value: cursor },
  });
  assert.deepEqual(plan.installed, ["Cursor"]);
  assert.deepEqual(plan.writes.map((write) => path.relative(home, write.path).split(path.sep)[0]), [
    ".comprehension-guard",
    ".comprehension-guard",
    ".cursor",
  ]);
  const next = config(plan, ".cursor", "hooks.json");
  assert.deepEqual(next.hooks.stop, [{ command: "mine.sh" }]);
  assert.equal(next.hooks.postToolUse.length, 1);
  const again = planHookInstall({ ...sources, upgradeOnly: true, claude: missing, codex: missing, cursor: { kind: "ok", value: next } });
  assert.deepEqual(again.installed, []);
});
