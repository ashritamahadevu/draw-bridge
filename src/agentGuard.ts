import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import * as vscode from "vscode";
import {
  DISK_FALLBACK_DELAY_MS,
  type AgentEdit,
  diffAddedText,
  editsFromHookEnvelope,
  claudeHooksConfigured,
  equivalentText,
  guardDirectory,
  hookTargetsWorkspace,
  isFreshEvent,
  isGitMetaPath,
  isIgnoredCodePath,
  isWatchableSourcePath,
  looksBinary,
  normPath,
  parseConfigText,
  planHookInstall,
  prepareHeldEdit,
  quizSnippet,
  resolveGuardHome,
  revertHunks,
  shouldQuizDiskBurst,
  shouldUseDiskFallback,
  snapshotFileName,
  withBaseline,
  type ConfigInput,
} from "./agentProtocol";
import { lockDocument } from "./documentLock";
import { hasOpenStream } from "./editGuard";
import {
  acceptedText,
  baselineOf,
  forgetFile,
  isKnownText,
  markListingComplete,
  noteAccepted,
  noteExisting,
} from "./editorBaseline";
import {
  holdPath,
  isAgentClaimed,
  isCoveredByEditorGate,
  markEditorGate,
  releasePath,
} from "./gateLock";
import { dashboardSetupFinished, recordFileEdges } from "./dashboard/service";
import { hasFeature } from "./license/entitlement";
import { targetFor } from "./memory/reviewTarget";
import { rangeForUnit } from "./codeHighlight";
import { checkShapeFor, collapseEdits, planForEdits, questionFocus, reviewTargets, type CodeChunk } from "./heldReview";
import { beginQuestion, runComprehensionGate } from "./quiz";
import { getProfile } from "./memory/remember";
import { readLearnerPreferences, saveCheckPreset } from "./learnerPrefs";
import { chooseCheckPreset } from "./quizPanel";
import { analyzeFiles, fileEdges } from "./sizing/analyze";
import type { LearnerPreferences } from "./sizing/chunkPolicy";
import { CheckOutcomes, GuidanceReminder, pauseDecision } from "./sizing/checkOutcome";
import { pauseSessionId, type PauseWire } from "./sizing/pauseSession";
import { ShellActivity, shellSignal, shellTouchesWorkspace } from "./shellActivity";
import { alertQuizWaiting } from "./quizNotice";
import { getCharThreshold, isEnabled, setQuizActive, state } from "./state";
import { recordWorkspaceFiles } from "./workspaceScan";

/**
 * Quizzes code written by Claude Code, Codex, the Cursor agent, or Gemini CLI.
 *
 * Hooks are the reliable signal: a notifier posts the tool payload to a
 * localhost port, or leaves a file in an inbox if the editor is closed.
 * Open files also get a fallback for large disk changes that did not come
 * from the focused editor. A burst of many files (git checkout, pull) is ignored.
 */

/** Quiet time after the agent's last tool call before the held code is checked. */
const REVIEW_SETTLE_MS = 1200;

type PendingDiskEdit = {
  fsPath: string;
  previous: string;
  current: string;
  snippet: string;
  /** The agent created this file, so there is no earlier text to put back. */
  created?: boolean;
  /** When the file last changed. */
  at: number;
};

/** A file written this long after git touched its metadata, or this long before, came from git. */
const GIT_AFTER_MS = 2000;
const GIT_BEFORE_MS = 800;
/** Files are checked after the command that wrote them ends, or after this long. */
const COMMAND_WAIT_MS = 60_000;

let activeContext: vscode.ExtensionContext | undefined;

export function registerAgentGuard(context: vscode.ExtensionContext): void {
  activeContext = context;
  const home = resolveGuardHome(process.env.COMPREHENSION_GUARD_HOME, os.homedir());
  const pending = new Map<string, PendingDiskEdit>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let reviewTimer: ReturnType<typeof setTimeout> | undefined;
  let reviewActive = false;
  const reviewQueue: AgentEdit[] = [];
  const checkWaiters: Array<() => void> = [];

  const checkBusy = (): boolean =>
    reviewActive || reviewQueue.length > 0 || reviewTimer !== undefined;

  const releaseCheckWaiters = (): void => {
    const waiters = checkWaiters.splice(0);
    for (const wake of waiters) {
      wake();
    }
  };

  const waitForCheckIdle = async (): Promise<void> => {
    while (checkBusy()) {
      await new Promise<void>((resolve) => {
        checkWaiters.push(resolve);
      });
    }
  };

  const scheduleReview = (): void => {
    if (reviewTimer) {
      clearTimeout(reviewTimer);
    }
    reviewTimer = setTimeout(() => void runSettledReview(), REVIEW_SETTLE_MS);
  };

  const collectReview = (body: unknown): void => {
    const edits = editsFromHookEnvelope(body, {
      readFile: readOptional,
      readSnapshot: (absPath) => readSnapshot(home, absPath),
    });
    for (const edit of edits) {
      const prepared = withBaseline(edit, edit.restore ? undefined : acceptedText(edit.filePath));
      const snippet = quizSnippet(prepared.snippet);
      if (snippet.length < getCharThreshold() || looksBinary(snippet) || isIgnoredCodePath(prepared.filePath)) {
        continue;
      }
      reviewQueue.push({ ...prepared, snippet });
    }
    if (reviewQueue.length > 0) {
      scheduleReview();
    }
  };

  const runSettledReview = async (): Promise<void> => {
    reviewTimer = undefined;
    if (reviewActive || reviewQueue.length === 0) {
      releaseCheckWaiters();
      return;
    }
    const batch = collapseEdits(reviewQueue.splice(0));
    reviewActive = true;
    state.processing = true;
    setQuizActive(true);
    for (const edit of batch) {
      holdPath(edit.filePath);
    }
    const alert = alertQuizWaiting(context, batch.map((edit) => edit.filePath));
    try {
      const chosen = await chooseCheckPreset(context.extensionUri, readPreferences().preset);
      if (!chosen) {
        checkOutcomes.record(
          "reverted",
          "Comprehension Guard removed the code from the last check because the check was closed before it passed. The file is back to the version from before that write. A later write will be checked again.",
        );
        for (const edit of batch) {
          await revertEdit(edit);
        }
        return;
      }
      await saveCheckPreset(chosen);
      const preferences = readPreferences();
      // Cursor edits often carry only the replaced text. Plan against the full file
      // so each question's line numbers match the editor.
      const held = await preparedEdits(batch);
      const planned = await planForEdits(held, preferences);
      const linked = await analyzeFiles(held.map((edit) => ({
        file: edit.filePath,
        source: edit.next ?? edit.restore?.next ?? edit.snippet,
      })));
      const grouped = new Map<string, { toPath: string; kind: "call" }[]>();
      for (const edge of fileEdges(linked)) {
        const list = grouped.get(edge.from) ?? [];
        list.push({ toPath: edge.to, kind: edge.kind });
        grouped.set(edge.from, list);
      }
      for (const [from, edges] of grouped) {
        void recordFileEdges(context, from, edges);
      }
      if (planned.chunks.length === 0) {
        // Tree-sitter can see units that score too low for a slot. Still ask
        // about the whole change instead of closing after the depth choice.
        await runGeneralReview(context, held);
        return;
      }
      if (checkShapeFor(preferences) === "chunks") {
        await runChunkReview(context, held, planned.chunks);
      } else {
        await runGeneralReview(context, held, planned.chunks);
      }
    } catch {
      checkOutcomes.record(
        "reverted",
        "Comprehension Guard removed the code from the last check because the check could not finish. The file is back to the version from before that write. A later write will be checked again.",
      );
      for (const edit of batch) {
        await revertEdit(edit);
      }
    } finally {
      alert.dispose();
      setQuizActive(false);
      state.processing = false;
      reviewActive = false;
      guidanceReminder.checkFinished();
      for (const edit of batch) {
        releasePath(edit.filePath);
      }
      await vscode.commands.executeCommand("setContext", "comprehensionGuard.holdingCode", false);
      if (reviewQueue.length > 0) {
        scheduleReview();
      } else {
        releaseCheckWaiters();
      }
    }
  };

  let gitTimes: number[] = [];
  let pendingSince = 0;
  const shells = new ShellActivity();
  /** Returns true when the event was about a terminal command. */
  const noteShell = (body: unknown): boolean => {
    const signal = shellSignal(body);
    if (!signal) {
      return false;
    }
    shells.note(signal, shellTouchesWorkspace(signal, workspaceRoots()));
    return true;
  };
  const fromGit = (item: PendingDiskEdit): boolean =>
    gitTimes.some((at) => item.at <= at + GIT_AFTER_MS && at <= item.at + GIT_BEFORE_MS);

  const acceptHook = (body: unknown): void => {
    if (!isEnabled() || !acceptIncoming(body)) {
      return;
    }
    if (noteShell(body) || !hookTargetsWorkspace(body, workspaceRoots())) {
      return;
    }
    collectReview(body);
  };

  const transport = startTransport(home, acceptHook, async (body) => {
    if (!isEnabled()) {
      return continueWire();
    }
    // Commands are not held. This is the only start signal Cursor sends for one.
    if (noteShell(body) || !hookTargetsWorkspace(body, workspaceRoots())) {
      return continueWire();
    }
    const pauseAgent = vscode.workspace.getConfiguration("comprehensionGuard").get<boolean>("agentPause", true) !== false;
    const waited = pauseAgent && checkBusy();
    if (waited) {
      if (reviewQueue.length > 0 && !reviewActive) {
        scheduleReview();
      }
      await waitForCheckIdle();
    } else if (reviewQueue.length > 0) {
      scheduleReview();
    }
    return pauseDecision(waited, checkOutcomes.take(), () => guidanceReminder.next(pauseSessionId(body)));
  });
  context.subscriptions.push(transport);

  const flushPending = (): void => {
    flushTimer = undefined;
    // Undoing a file while its command is still writing would leave a half-finished change.
    if (shells.running() && Date.now() - pendingSince < COMMAND_WAIT_MS) {
      flushTimer = setTimeout(flushPending, 400);
      return;
    }
    const written = [...pending.values()];
    pending.clear();
    const items = written.filter((item) => !fromGit(item));
    const skipped = shouldQuizDiskBurst(items.length) ? written.filter(fromGit) : written;
    gitTimes = gitTimes.filter((at) => at > Date.now() - GIT_AFTER_MS);
    for (const item of skipped) {
      if (!isAgentClaimed(item.fsPath)) {
        noteAccepted(item.fsPath, item.current);
      }
    }
    if (skipped.length === written.length) {
      return;
    }
    for (const item of items) {
      if (isAgentClaimed(item.fsPath) || isCoveredByEditorGate(item.fsPath, item.snippet)) {
        continue;
      }
      if (item.snippet.length < getCharThreshold()) {
        noteAccepted(item.fsPath, item.current);
        continue;
      }
      reviewQueue.push({
        agent: "disk",
        filePath: item.fsPath,
        snippet: item.snippet,
        hunks: [],
        restore: item.created ? undefined : { previous: item.previous, next: item.current },
        created: item.created,
        next: item.current,
      });
      scheduleReview();
    }
  };

  const scheduleFlush = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer);
    } else {
      pendingSince = Date.now();
    }
    const delay = pending.size <= 1 ? 160 : DISK_FALLBACK_DELAY_MS;
    flushTimer = setTimeout(flushPending, delay);
  };

  for (const doc of vscode.workspace.textDocuments) {
    rememberOpen(doc, pending);
  }

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => rememberOpen(doc, pending)),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      observeDocument(event, pending, scheduleFlush);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("comprehensionGuard.installAgentHooks", () => {
      void installAgentHooks(context, home);
    }),
  );

  void offerHookSetup(context, home);

  context.subscriptions.push({
    dispose: () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
      }
      if (reviewTimer) {
        clearTimeout(reviewTimer);
      }
    },
  });

  void offerHeldEdits(home, (edit) => {
    reviewQueue.push(edit);
    scheduleReview();
  });

  void seedWorkspaceBaselines();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== "file") {
      continue;
    }
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, "**/*"),
    );
    const onDisk = (uri: vscode.Uri): void => {
      void noteDiskChange(uri.fsPath, pending, scheduleFlush, () => {
        gitTimes.push(Date.now());
      }, () => shells.active(), () => reviewActive);
    };
    watcher.onDidChange(onDisk);
    watcher.onDidCreate(onDisk);
    context.subscriptions.push(watcher);
  }
  void refreshHookScripts(context, home);
}

async function seedWorkspaceBaselines(): Promise<void> {
  const complete = await Promise.all(workspaceRoots().map((root) => recordWorkspaceFiles(root)));
  if (complete.every(Boolean)) {
    markListingComplete();
  }
}

async function noteDiskChange(
  fsPath: string,
  pending: Map<string, PendingDiskEdit>,
  scheduleFlush: () => void,
  markGit: () => void,
  agentIsActive: () => boolean,
  agentReviewOpen: () => boolean,
): Promise<void> {
  if (isGitMetaPath(fsPath)) {
    markGit();
    return;
  }
  if (!isWatchableSourcePath(fsPath) || isAgentClaimed(fsPath) || hasOpenStream(fsPath)) {
    return;
  }
  // During a paste or inline check, this may be that check's own file being saved.
  // During an agent check, its files are claimed above, so any other write is a new one.
  if (state.processing && !agentReviewOpen()) {
    noteExisting(fsPath);
    return;
  }
  const active = vscode.window.activeTextEditor;
  if (active && normPath(active.document.uri.fsPath) === normPath(fsPath) && active.document.isDirty) {
    return;
  }
  let current = "";
  try {
    current = await fs.promises.readFile(fsPath, "utf8");
  } catch {
    return;
  }
  if (looksBinary(current)) {
    noteExisting(fsPath);
    return;
  }
  if (!isEnabled() || !agentIsActive()) {
    noteAccepted(fsPath, current);
    return;
  }
  const baseline = baselineOf(fsPath);
  if (baseline.kind === "unknown") {
    // Without the earlier text, a failed check could only empty or delete the file.
    noteAccepted(fsPath, current);
    void vscode.window.setStatusBarMessage(
      "Comprehension Guard: skipped " + path.basename(fsPath) + " because its earlier version was not recorded.",
      6000,
    );
    return;
  }
  const previous = baseline.kind === "text" ? baseline.text : "";
  if (equivalentText(previous, current)) {
    return;
  }
  const snippet = previous ? diffAddedText(previous, current) : current;
  if (snippet.length < getCharThreshold() || (baseline.kind === "new" && isKnownText(current))) {
    noteAccepted(fsPath, current);
    return;
  }
  const key = normPath(fsPath);
  const tracked = pending.get(key);
  pending.set(key, {
    fsPath,
    previous: tracked?.previous ?? previous,
    current,
    snippet: diffAddedText(tracked?.previous ?? previous, current),
    created: tracked ? tracked.created : baseline.kind === "new",
    at: Date.now(),
  });
  scheduleFlush();
}

async function refreshHookScripts(context: vscode.ExtensionContext, home: string): Promise<void> {
  const dir = guardDirectory(home);
  for (const name of ["notify.js", "pause.js"]) {
    try {
      const source = await fs.promises.readFile(path.join(context.extensionPath, "hook", name), "utf8");
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, name), source, { mode: 0o600 });
    } catch {
      // The install command reports a missing script.
    }
  }
  try {
    const settingsPath = path.join(home, ".claude", "settings.json");
    const raw = await fs.promises.readFile(settingsPath, "utf8");
    if (!raw.includes("|Bash|")) {
      await installAgentHooks(context, home);
      return;
    }
  } catch {
    // No Claude settings yet.
  }
  await installAgentHooks(context, home, true);
}

function workspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) =>
    folder.uri.scheme === "file" ? folder.uri.fsPath : "",
  ).filter((root) => root.length > 0);
}

function heldPath(home: string, filePath: string): string {
  return path.join(guardDirectory(home), "held", snapshotFileName(filePath) + ".json");
}

const heldKeys = new Set<string>();

async function persistHeld(home: string, edit: AgentEdit): Promise<void> {
  const file = heldPath(home, edit.filePath);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, JSON.stringify(edit), "utf8");
  heldKeys.add(normPath(edit.filePath) + "\0" + quizSnippet(edit.snippet));
}

async function clearHeld(home: string, filePath: string): Promise<void> {
  await fs.promises.rm(heldPath(home, filePath), { force: true });
}

async function offerHeldEdits(
  home: string,
  enqueue: (edit: AgentEdit, group?: string) => void,
): Promise<void> {
  const dir = path.join(guardDirectory(home), "held");
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  const edits: AgentEdit[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue;
    }
    try {
      const raw = await fs.promises.readFile(path.join(dir, name), "utf8");
      const edit = JSON.parse(raw) as AgentEdit;
      if (edit && typeof edit.filePath === "string" && typeof edit.snippet === "string") {
        edits.push(edit);
      }
    } catch {
      // Skip a damaged record.
    }
  }
  if (edits.length === 0 || !isEnabled()) {
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    "Comprehension Guard: " + edits.length + " agent edit" + (edits.length === 1 ? "" : "s") + " still need a check.",
    "Check them",
    "Discard",
  );
  if (choice === "Discard") {
    for (const edit of edits) {
      await clearHeld(home, edit.filePath);
    }
    return;
  }
  if (choice !== "Check them") {
    return;
  }
  for (const edit of edits) {
    enqueue(edit);
  }
}


function observeDocument(
  event: vscode.TextDocumentChangeEvent,
  pending: Map<string, PendingDiskEdit>,
  scheduleFlush: () => void,
): void {
  const doc = event.document;
  if (doc.uri.scheme !== "file") {
    return;
  }
  const fsPath = doc.uri.fsPath;
  if (state.suppressEditGuard || state.processing || isAgentClaimed(fsPath)) {
    return;
  }

  const key = normPath(fsPath);
  const current = doc.getText();
  if (!isEnabled()) {
    if (!pending.has(key)) {
      noteAccepted(fsPath, current);
    }
    return;
  }
  // A streamed insertion is still arriving. Accepting it now, or queueing a
  // disk check, would split one AI write into pieces.
  if (hasOpenStream(fsPath)) {
    return;
  }
  const tracked = pending.get(key);
  if (tracked) {
    pending.set(key, {
      fsPath,
      previous: tracked.previous,
      current,
      snippet: diffAddedText(tracked.previous, current),
      created: tracked.created,
      at: Date.now(),
    });
    scheduleFlush();
    return;
  }

  const previous = acceptedText(fsPath);
  const active = vscode.window.activeTextEditor;
  const isActive = !!active && active.document === doc;
  const threshold = getCharThreshold();
  let totalInserted = 0;
  let bigSingle = false;
  for (const change of event.contentChanges) {
    totalInserted += change.text.length;
    if (change.text.length >= threshold) {
      bigSingle = true;
    }
  }

  // The inline guard records the accepted text when it finishes this insertion.
  // It does not run for a clean file, so a saved write stays on this path.
  if (isActive && bigSingle && doc.isDirty && !isUndoRedo(event)) {
    return;
  }

  let onDisk = "";
  try {
    onDisk = fs.readFileSync(fsPath, "utf8");
  } catch {
    noteAccepted(fsPath, current);
    return;
  }
  if (!equivalentText(onDisk, current)) {
    const added = previous === undefined ? "" : diffAddedText(previous, current);
    // Autosave writes this buffer a moment later. Accepting it now makes that
    // save look unchanged, so a large Copilot edit never raises a check.
    if (
      added.length >= threshold &&
      !isUndoRedo(event) &&
      !isIgnoredCodePath(fsPath)
    ) {
      pending.set(key, { fsPath, previous: previous ?? "", current, snippet: added, at: Date.now() });
      scheduleFlush();
      return;
    }
    noteAccepted(fsPath, current);
    return;
  }

  const take = shouldUseDiskFallback({
    suppressed: false,
    processing: false,
    claimed: false,
    undoOrRedo: isUndoRedo(event),
    ignoredPath: isIgnoredCodePath(fsPath),
    isActive,
    isDirty: doc.isDirty,
    bigSingle,
    totalInserted,
    threshold,
    hasBaseline: previous !== undefined,
  });

  if (!take || previous === undefined || looksBinary(current) || looksBinary(previous)) {
    noteAccepted(fsPath, current);
    return;
  }

  const snippet = diffAddedText(previous, current);
  if (snippet.length < threshold) {
    noteAccepted(fsPath, current);
    return;
  }

  pending.set(key, { fsPath, previous, current, snippet, at: Date.now() });
  scheduleFlush();
}

function rememberOpen(doc: vscode.TextDocument, pending: Map<string, PendingDiskEdit>): void {
  if (doc.uri.scheme !== "file") {
    return;
  }
  if (isAgentClaimed(doc.uri.fsPath) || pending.has(normPath(doc.uri.fsPath))) {
    return;
  }
  if (acceptedText(doc.uri.fsPath) === undefined) {
    noteAccepted(doc.uri.fsPath, doc.getText());
  }
}

async function preparedEdits(edits: AgentEdit[]): Promise<AgentEdit[]> {
  const held: AgentEdit[] = [];
  for (const edit of edits) {
    held.push(prepareHeldEdit(edit, await readText(edit.filePath), acceptedText(edit.filePath)));
  }
  return held;
}

/** Puts the code this check is about into the open editor, even if the buffer is still the earlier file. */
async function showReviewedCode(edit: AgentEdit): Promise<vscode.TextDocument> {
  const uri = vscode.Uri.file(edit.filePath);
  let doc = await vscode.workspace.openTextDocument(uri);
  const next = edit.restore?.next ?? edit.next;
  if (next !== undefined && !equivalentText(doc.getText(), next)) {
    await replaceDocument(doc, next);
    doc = await vscode.workspace.openTextDocument(uri);
  }
  return doc;
}

async function runGeneralReview(
  context: vscode.ExtensionContext,
  edits: AgentEdit[],
  chunks?: CodeChunk[],
): Promise<void> {
  const held = await preparedEdits(edits);
  const snippet = held
    .map((edit) => quizSnippet(edit.snippet))
    .filter((text) => text.trim().length > 0)
    .join("\n\n")
    .slice(0, 8000);
  const first = held[0];
  if (!first) {
    return;
  }
  const groupId = crypto.randomUUID();
  const asked = reviewTargets(chunks, { code: snippet, filePath: first.filePath });
  if (asked.length === 0) {
    for (const edit of held) {
      const kept = edit.restore?.next ?? edit.next;
      if (kept !== undefined) {
        noteAccepted(edit.filePath, kept);
      }
    }
    return;
  }
  const preferences = readPreferences();
  const questions = asked.map((item) =>
    beginQuestion({
      context,
      snippet: item.code,
      language: languageFromPath(item.filePath),
      ...questionFocus(item, preferences),
    }),
  );
  const locks = new Map<string, ReturnType<typeof lockDocument>>();
  let passedAll = false;
  try {
    for (const edit of held) {
      try {
        const doc = await showReviewedCode(edit);
        locks.set(normPath(edit.filePath), lockDocument(doc));
      } catch {
        // A missing file is still covered by the later revert.
      }
    }
    const results: { passed: boolean }[] = [];
    for (let index = 0; index < asked.length; index += 1) {
      const item = asked[index];
      const heldEdit = held.find((edit) => normPath(edit.filePath) === normPath(item.filePath));
      const doc = heldEdit
        ? await showReviewedCode(heldEdit)
        : await vscode.workspace.openTextDocument(vscode.Uri.file(item.filePath));
      const editor = await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
      const range = item.startLine
        ? rangeForUnit(doc, item.code, item.startLine, item.endLine) ?? changedRange(doc, heldEdit)
        : changedRange(doc, heldEdit);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      void vscode.window.setStatusBarMessage(
        `Comprehension Guard: question ${index + 1} of ${asked.length}.`,
        4000,
      );
      const topic = topicOf(chunks?.[index]) ?? item.filePath;
      const passed = await runComprehensionGate(item.code, context, languageFromPath(item.filePath), {
        source: "agent",
        filePath: item.filePath,
        prepared: questions[index],
        editor,
        range,
        lock: locks.get(normPath(item.filePath)),
        shape: "general",
        groupId,
        topic,
        target: targetFor(chunks?.[index]?.fact, item.filePath),
        progress: { index: index + 1, total: asked.length },
      });
      results.push({ passed });
    }
    passedAll = batchKept(results);
    if (!passedAll) {
      checkOutcomes.record(
        "reverted",
        "Comprehension Guard removed the code from the last check because too few questions were passed. The file is back to the version from before that write. A later write will be checked again.",
      );
      return;
    }
    checkOutcomes.record("kept");
    for (const edit of held) {
      markEditorGate(edit.filePath, edit.snippet);
      const kept = edit.restore?.next ?? edit.next;
      if (kept !== undefined) {
        noteAccepted(edit.filePath, kept);
      }
    }
  } finally {
    for (const lock of locks.values()) {
      lock.release();
    }
    if (!passedAll) {
      for (const edit of held) {
        await revertEdit(edit);
      }
    }
  }
}

async function runChunkReview(
  context: vscode.ExtensionContext,
  edits: AgentEdit[],
  chunks: CodeChunk[],
): Promise<void> {
  await vscode.commands.executeCommand("setContext", "comprehensionGuard.holdingCode", true);
  const locks = new Map<string, ReturnType<typeof lockDocument>>();
  const groupId = crypto.randomUUID();
  const held = await preparedEdits(edits);
  const targets = reviewTargets(chunks, { code: "", filePath: chunks[0]?.filePath ?? "" });
  const preferences = readPreferences();
  const questions = targets.map((target) =>
    beginQuestion({
      context,
      snippet: target.code,
      language: languageFromPath(target.filePath),
      ...questionFocus(target, preferences),
    }),
  );
  let passedAll = false;
  try {
    for (const edit of held) {
      try {
        const doc = await showReviewedCode(edit);
        locks.set(normPath(edit.filePath), lockDocument(doc));
      } catch {
        // A missing file is still covered by the later revert.
      }
    }
    const results: { passed: boolean }[] = [];
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      const heldEdit = held.find((edit) => normPath(edit.filePath) === normPath(target.filePath));
      const doc = heldEdit
        ? await showReviewedCode(heldEdit)
        : await vscode.workspace.openTextDocument(vscode.Uri.file(target.filePath));
      const editor = await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
      const range = rangeForUnit(doc, target.code, target.startLine, target.endLine)
        ?? lineRange(doc, target.startLine ?? 1, target.endLine ?? target.startLine ?? 1);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      void vscode.window.setStatusBarMessage(
        `Comprehension Guard: ${target.unit} (${index + 1} of ${targets.length}).`,
        4000,
      );
      const topic = topicOf(chunks[index]) ?? target.unit;
      const passed = await runComprehensionGate(target.code, context, languageFromPath(target.filePath), {
        source: "agent",
        filePath: target.filePath,
        prepared: questions[index],
        editor,
        range,
        lock: locks.get(normPath(target.filePath)),
        shape: "chunk",
        groupId,
        topic,
        target: targetFor(chunks[index]?.fact, target.filePath),
        progress: { index: index + 1, total: targets.length },
      });
      results.push({ passed });
    }
    passedAll = batchKept(results);
    if (!passedAll) {
      checkOutcomes.record(
        "reverted",
        "Comprehension Guard removed the code from the last check because too few questions were passed. The file is back to the version from before that write. A later write will be checked again.",
      );
      return;
    }
    checkOutcomes.record("kept");
    for (const edit of held) {
      const kept = edit.restore?.next ?? edit.next;
      if (kept !== undefined) {
        noteAccepted(edit.filePath, kept);
      }
      markEditorGate(edit.filePath, edit.snippet);
    }
    void vscode.window.showInformationMessage("Comprehension Guard: enough chunk checks passed. The generated code stays.");
  } finally {
    for (const lock of locks.values()) {
      lock.release();
    }
    locks.clear();
    if (!passedAll) {
      for (const edit of held) {
        await revertEdit(edit);
      }
    }
  }
}

const checkOutcomes = new CheckOutcomes();
const guidanceReminder = new GuidanceReminder();

function changedRange(document: vscode.TextDocument, edit: AgentEdit | undefined): vscode.Range {
  const previous = edit?.restore?.previous;
  const current = document.getText();
  if (previous === undefined || previous === current) {
    return lineRange(document, 1, document.lineCount);
  }
  const before = previous.split(/\r?\n/);
  const after = current.split(/\r?\n/);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let endBefore = before.length - 1;
  let endAfter = after.length - 1;
  while (endBefore >= start && endAfter >= start && before[endBefore] === after[endAfter]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  return lineRange(document, start + 1, Math.max(start + 1, endAfter + 1));
}

function lineRange(document: vscode.TextDocument, startLine: number, endLine: number): vscode.Range {
  const start = Math.max(0, startLine - 1);
  const end = Math.min(document.lineCount - 1, Math.max(start, endLine - 1));
  return new vscode.Range(new vscode.Position(start, 0), document.lineAt(end).range.end);
}

/** Writes the generated code into the file after a pass or Bypass. */
async function applyHeldEdit(edit: AgentEdit): Promise<boolean> {
  const next = edit.restore?.next ?? edit.next;
  const previous = edit.restore?.previous;
  if (next === undefined) {
    return false;
  }
  const open = findOpen(edit.filePath);
  const current = open ? open.getText() : await readText(edit.filePath);
  if (current !== undefined && equivalentText(current, next)) {
    noteAccepted(edit.filePath, next);
    return true;
  }
  if (edit.created || previous === "") {
    await fs.promises.mkdir(path.dirname(edit.filePath), { recursive: true });
    await fs.promises.writeFile(edit.filePath, next, "utf8");
    if (open) {
      await replaceDocument(open, next);
    }
    noteAccepted(edit.filePath, next);
    return true;
  }
  if (previous === undefined) {
    return false;
  }
  return writeBack(edit.filePath, next, previous);
}

async function revertEdit(edit: AgentEdit): Promise<boolean> {
  if (edit.created) {
    // It goes to the trash even if the agent changed it again, so nothing is lost for good.
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(edit.filePath), { useTrash: true });
    } catch {
      return false;
    }
    forgetFile(edit.filePath);
    return true;
  }
  if (edit.restore) {
    return writeBack(edit.filePath, edit.restore.previous, edit.restore.next);
  }
  if (edit.hunks.length === 0) {
    return false;
  }
  const open = findOpen(edit.filePath);
  if (open) {
    const fromBuffer = revertHunks(open.getText(), edit.hunks);
    if (fromBuffer !== open.getText()) {
      return writeBack(edit.filePath, fromBuffer, open.getText());
    }
  }
  const disk = await readText(edit.filePath);
  if (disk === undefined) {
    return false;
  }
  const fromDisk = revertHunks(disk, edit.hunks);
  if (fromDisk === disk) {
    return false;
  }
  try {
    await fs.promises.writeFile(edit.filePath, fromDisk, "utf8");
  } catch {
    return false;
  }
  noteAccepted(edit.filePath, fromDisk);
  return true;
}

async function writeBack(fsPath: string, next: string, _expected: string): Promise<boolean> {
  try {
    await fs.promises.mkdir(path.dirname(fsPath), { recursive: true });
    await fs.promises.writeFile(fsPath, next, "utf8");
  } catch {
    return false;
  }
  const open = findOpen(fsPath);
  if (open && !equivalentText(open.getText(), next)) {
    const applied = await replaceDocument(open, next);
    if (!applied) {
      return false;
    }
  }
  noteAccepted(fsPath, open?.getText() ?? next);
  return true;
}

async function replaceDocument(doc: vscode.TextDocument, text: string): Promise<boolean> {
  const full = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, full, text);
  return vscode.workspace.applyEdit(edit);
}

async function offerHookSetup(context: vscode.ExtensionContext, home: string): Promise<void> {
  if (!(await dashboardSetupFinished())) {
    const choice = await vscode.window.showInformationMessage(
      "Comprehension Guard: open the DrawBridge dashboard first and finish setup. The extension will pick up the provider, key, and hooks after that.",
      "Install hooks",
    );
    if (choice === "Install hooks") {
      await installAgentHooks(context, home);
    }
    return;
  }
  const claude = readConfig(path.join(home, ".claude", "settings.json"));
  const dir = guardDirectory(home);
  const scriptsPresent = fs.existsSync(path.join(dir, "notify.js")) && fs.existsSync(path.join(dir, "pause.js"));
  if (claude.kind === "ok" && claudeHooksConfigured(claude.value) && scriptsPresent) {
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    "Comprehension Guard: agent hooks are not installed, so Claude Code edits will not raise a quiz. Progress tracking connects on its own when the DrawBridge desktop app is running.",
    "Install hooks",
  );
  if (choice === "Install hooks") {
    await installAgentHooks(context, home);
  }
}

async function installAgentHooks(
  context: vscode.ExtensionContext,
  home: string,
  /** Quietly refreshes hooks that an older version installed, and adds no new ones. */
  upgradeOnly = false,
): Promise<void> {
  const sourcePath = path.join(context.extensionPath, "hook", "notify.js");
  let scriptSource: string;
  try {
    scriptSource = await fs.promises.readFile(sourcePath, "utf8");
  } catch {
    void vscode.window.showErrorMessage(
      "Comprehension Guard: notifier script is missing from the extension install.",
    );
    return;
  }
  let pauseSource: string | undefined;
  try {
    pauseSource = await fs.promises.readFile(path.join(context.extensionPath, "hook", "pause.js"), "utf8");
  } catch {
    void vscode.window.showWarningMessage(
      "Comprehension Guard: pause script is missing from the extension install. Agent pause was not installed.",
    );
  }
  let skillSource: string | undefined;
  try {
    skillSource = await fs.promises.readFile(
      path.join(context.extensionPath, "hook", "drawbridge-dogfood", "SKILL.md"),
      "utf8",
    );
  } catch {
    void vscode.window.showWarningMessage(
      "Comprehension Guard: dogfood skill is missing from the extension install. It was not installed.",
    );
  }
  const nodePath = resolveNodeBinary();
  const plan = planHookInstall({
    upgradeOnly,
    homeDir: home,
    nodePath,
    scriptSource,
    pauseSource,
    skillSource,
    claude: readConfig(path.join(home, ".claude", "settings.json")),
    codex: readConfig(path.join(home, ".codex", "hooks.json")),
    cursor: readConfig(path.join(home, ".cursor", "hooks.json")),
    gemini: readConfig(path.join(home, ".gemini", "settings.json")),
    copilot: readConfig(path.join(home, ".copilot", "hooks", "comprehension-guard.json")),
    droid: readConfig(path.join(home, ".factory", "hooks.json")),
    goose: readConfig(path.join(home, ".agents", "plugins", "comprehension-guard", "hooks", "hooks.json")),
    antigravity: readConfig(path.join(home, ".gemini", "config", "hooks.json")),
  });
  if (upgradeOnly && plan.installed.length === 0) {
    return;
  }
  for (const write of plan.writes) {
    await fs.promises.mkdir(path.dirname(write.path), { recursive: true });
    await fs.promises.writeFile(write.path, write.contents, { mode: 0o600 });
  }
  const parts: string[] = [];
  if (plan.installed.length > 0) {
    parts.push((upgradeOnly ? "Updated" : "Installed") + " hooks for " + plan.installed.join(", ") + ".");
  }
  if (plan.unchanged.length > 0 && !upgradeOnly) {
    parts.push("Already set up: " + plan.unchanged.join(", ") + ".");
  }
  parts.push(
    "Start a new agent session so the hooks load. In Codex, run /hooks and trust the comprehension-guard hook.",
  );
  if (skillSource && !upgradeOnly) {
    parts.push("The DrawBridge issue skill was installed for Claude, Cursor, and Codex.");
  }
  if (nodePath === "node") {
    parts.push("Node was not found on PATH; the hook command uses `node` and will fail until it is installed.");
  }
  void vscode.window.showInformationMessage("Comprehension Guard: " + parts.join(" "));
  if (plan.errors.length > 0) {
    void vscode.window.showWarningMessage(
      "Comprehension Guard: " + plan.errors.join(" "),
    );
  }
}

function startTransport(
  home: string,
  onEvent: (body: unknown) => void,
  onPause: (body: unknown) => Promise<PauseWire>,
): vscode.Disposable {
  const dir = guardDirectory(home);
  const token = crypto.randomBytes(16).toString("hex");
  const endpointFile = path.join(dir, "endpoint.json");
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (req.method !== "POST" || (pathname !== "/event" && pathname !== "/pause")) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers["x-guard-token"] !== token) {
      res.writeHead(401);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2_000_000) {
        rejected = true;
        res.writeHead(413);
        res.end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) {
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (pathname === "/pause") {
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          writePause(res, continueWire());
          return;
        }
        void onPause(body)
          .then((decision) => {
            if (!res.writableEnded) {
              writePause(res, decision);
            }
          })
          .catch(() => {
            if (!res.writableEnded) {
              writePause(res, continueWire());
            }
          });
        return;
      }
      res.writeHead(204);
      res.end();
      try {
        onEvent(JSON.parse(raw));
      } catch {
        // Ignore malformed bodies.
      }
    });
  });
  server.on("error", () => {
    void vscode.window.showWarningMessage(
      "Comprehension Guard: could not listen for AI agent edits. Hook events will queue on disk until the editor is restarted.",
    );
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      endpointFile,
      JSON.stringify({ port: addr.port, token, pid: process.pid }) + "\n",
      { mode: 0o600 },
    );
  });

  const inbox = path.join(dir, "inbox");
  const poll = setInterval(() => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(inbox);
    } catch {
      return;
    }
    names.sort();
    for (const name of names) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const full = path.join(inbox, name);
      let raw: string;
      try {
        raw = fs.readFileSync(full, "utf8");
        fs.unlinkSync(full);
      } catch {
        continue;
      }
      try {
        onEvent(JSON.parse(raw));
      } catch {
        // Drop unreadable events.
      }
    }
  }, 200);

  return {
    dispose: () => {
      clearInterval(poll);
      server.close();
      try {
        const current = JSON.parse(fs.readFileSync(endpointFile, "utf8")) as { pid?: number; token?: string };
        if (current.pid === process.pid && current.token === token) {
          fs.unlinkSync(endpointFile);
        }
      } catch {
        // Already gone.
      }
    },
  };
}

function writePause(res: http.ServerResponse, body: PauseWire): void {
  const raw = JSON.stringify(body);
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(raw),
  });
  res.end(raw);
}

function continueWire(): PauseWire {
  return { allow: true, reason: "continue", userMessage: "", agentMessage: "" };
}

function readPreferences(): LearnerPreferences {
  return readLearnerPreferences(activeContext);
}

/** Keep the whole batch when the pass fraction meets the strictness threshold. Unset strictness keeps at 50%. */
export function batchKeepThreshold(strictness?: string, entitled = hasFeature("strictness")): number {
  if (!entitled) {
    return 0.5;
  }
  if (strictness === "standard") {
    return 0.7;
  }
  if (strictness === "strict") {
    return 1;
  }
  return 0.5;
}

export function batchMeetsThreshold(passed: number, total: number, strictness?: string, entitled = hasFeature("strictness")): boolean {
  if (total === 0) {
    return true;
  }
  return passed / total >= batchKeepThreshold(strictness, entitled);
}

function batchKept(results: { passed: boolean }[]): boolean {
  const passed = results.filter((result) => result.passed).length;
  const inspected = vscode.workspace.getConfiguration("comprehensionGuard").inspect<string>("strictness");
  const profile = activeContext ? getProfile(activeContext).strictness : undefined;
  const explicit = profile || inspected?.workspaceFolderValue || inspected?.workspaceValue || inspected?.globalValue;
  return batchMeetsThreshold(passed, results.length, explicit);
}

export function topicOf(chunk: CodeChunk | undefined): string | undefined {
  if (!chunk) {
    return undefined;
  }
  const signature = chunk.fact.signature?.trim();
  const unit = chunk.unit?.trim();
  const label = signature || unit;
  if (!label) {
    return chunk.filePath;
  }
  return `${chunk.filePath}:${label}`.slice(0, 200);
}

function languageFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const names: Record<string, string> = {
    ".js": "javascript",
    ".jsx": "javascriptreact",
    ".ts": "typescript",
    ".tsx": "typescriptreact",
    ".py": "python",
    ".go": "go",
    ".rs": "rust",
    ".java": "java",
    ".rb": "ruby",
    ".php": "php",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".cc": "cpp",
  };
  return names[ext] ?? "";
}

function acceptIncoming(body: unknown): boolean {
  if (!body || typeof body !== "object") {
    return false;
  }
  const receivedAt = (body as { receivedAt?: unknown }).receivedAt;
  if (typeof receivedAt !== "number") {
    return true;
  }
  return isFreshEvent(receivedAt, Date.now());
}

function readConfig(filePath: string): ConfigInput {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { kind: "missing" };
    }
    const reason = err instanceof Error ? err.message : "unreadable";
    return { kind: "invalid", reason };
  }
  if (!text.trim()) {
    return { kind: "missing" };
  }
  const parsed = parseConfigText(text);
  if (!parsed.ok) {
    return { kind: "invalid", reason: parsed.reason };
  }
  return { kind: "ok", value: parsed.value };
}

function readOptional(fsPath: string): string | undefined {
  try {
    return fs.readFileSync(fsPath, "utf8");
  } catch {
    return undefined;
  }
}

function readSnapshot(home: string, absPath: string): string | undefined {
  try {
    return fs.readFileSync(
      path.join(guardDirectory(home), "snapshots", snapshotFileName(absPath)),
      "utf8",
    );
  } catch {
    return undefined;
  }
}

async function readText(fsPath: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(fsPath, "utf8");
  } catch {
    return undefined;
  }
}

async function rememberFile(fsPath: string): Promise<void> {
  const open = findOpen(fsPath);
  if (open) {
    noteAccepted(fsPath, open.getText());
    return;
  }
  const disk = await readText(fsPath);
  if (disk !== undefined) {
    noteAccepted(fsPath, disk);
  }
}

function findOpen(fsPath: string): vscode.TextDocument | undefined {
  const want = normPath(fsPath);
  return vscode.workspace.textDocuments.find(
    (doc) => doc.uri.scheme === "file" && normPath(doc.uri.fsPath) === want,
  );
}

function resolveNodeBinary(): string {
  const override = process.env.COMPREHENSION_GUARD_NODE;
  if (override && override.trim()) {
    return override.trim();
  }
  try {
    const command = process.platform === "win32" ? "where.exe" : "which";
    const out = execFileSync(command, ["node"], { encoding: "utf8" });
    const first = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (first) {
      return first;
    }
  } catch {
    // Fall through to a PATH lookup at hook time.
  }
  return "node";
}

function agentLabel(agent: string): string {
  if (agent === "claude-code") {
    return "Claude Code";
  }
  if (agent === "codex") {
    return "Codex";
  }
  if (agent === "cursor") {
    return "Cursor agent";
  }
  if (agent === "gemini") {
    return "Gemini CLI";
  }
  if (agent === "droid") {
    return "Droid";
  }
  if (agent === "goose") {
    return "Goose";
  }
  if (agent === "antigravity") {
    return "Antigravity";
  }
  if (agent === "disk") {
    return "an external edit";
  }
  return "an AI coding agent";
}

function isUndoRedo(event: vscode.TextDocumentChangeEvent): boolean {
  return (
    event.reason === vscode.TextDocumentChangeReason.Undo ||
    event.reason === vscode.TextDocumentChangeReason.Redo
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
