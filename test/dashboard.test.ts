import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { startDashboardBackend } from "../desktop/backend/server";
import { DashboardOutbox } from "../src/dashboard/outbox";
import { isCommitEvent, isReviewEvent, localEndpoint, type ReviewEvent } from "../src/dashboard/protocol";
import { recordMastery, recordReview, registerDashboardSync } from "../src/dashboard/service";
import { parseEditorScheme, parseRecallCardId, parseRecallTopic, recallUri } from "../src/dashboard/recallLink";
import { weekKey } from "../src/dashboard/rank";
import { settings, panels, resetStub, window as vscodeWindow, Position } from "./network/vscodeStub";
import { fakeContext, MCQ_QUESTION, FREE_TEXT_QUESTION, judgeJson } from "./network/harness";
import { clearQuestionCache } from "../src/llm";
import { runComprehensionGate, runSession } from "../src/quiz";
import { getStats } from "../src/store";
import { batchKeepThreshold, batchMeetsThreshold, topicOf } from "../src/agentGuard";
import type { GeneratedQuestion } from "../src/types";
import type { CodeChunk } from "../src/heldReview";

const token = "a".repeat(64);
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
function event(outcome: ReviewEvent["outcome"] = "pass", score: number | null = 1): ReviewEvent {
  return {
    schemaVersion: 1, type: "review.recorded", eventId: randomUUID(), installationId: "test-install",
    occurredAt: Date.now(), project: { id: "project-1", name: "Example" },
    concepts: ["control-flow"], topic: "", question: "What returns?", answer: "One", feedback: "Correct.",
    misconception: "", outcome, score, source: "agent", mode: "free-text", shape: "general",
    groupId: randomUUID(), filePath: "src/app.ts", retries: 0, masteryAfter: score,
  };
}
async function fixture(t: import("node:test").TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-test-"));
  const databasePath = path.join(directory, "dashboard.sqlite");
  const backend = await startDashboardBackend({ databasePath, token, port: 0 });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await backend.close(); } };
  // Windows cannot delete an open SQLite file. Close before removing the fixture.
  t.after(async () => {
    await close();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const request = (route: string, body?: unknown, override: Record<string, string> = {}) => fetch(backend.endpoint + route, {
    method: body === undefined ? "GET" : "POST", headers: { ...headers, ...override },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { directory, databasePath, backend, close, request };
}

test("local receiver commits before acknowledgement; duplicate retry survives restart", async t => {
  const f = await fixture(t); const e = event();
  const response = await f.request("/v1/events", e);
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { eventId: e.eventId });
  assert.equal((await f.request("/v1/events", e)).status, 200);
  assert.equal(f.backend.database.history().length, 1);
  const conflicting = structuredClone(e); conflicting.answer = "Different";
  assert.equal((await f.request("/v1/events", conflicting)).status, 409);
  await f.close();
  const restarted = await startDashboardBackend({ databasePath: f.databasePath, token, port: 0 });
  try { assert.deepEqual(restarted.database.history(), [e]); }
  finally { await restarted.close(); }
});

test("receiver rejects unauthenticated, browser, malformed, oversized, unsupported, and invalid requests", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("/v1/events", event(), { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await f.request("/v1/history", undefined, { Origin: "https://example.com" })).status, 403);
  assert.equal((await f.request("/v1/events", { schemaVersion: 2 })).status, 400);
  const e = event(); e.score = 6;
  assert.equal((await f.request("/v1/events", e)).status, 400);
  assert.equal((await f.request("/v1/events", { huge: "x".repeat(140000) })).status, 413);
  assert.equal((await f.request("/v1/history?limit=201")).status, 400);
  assert.equal((await f.request("/v1/growth?days=365")).status, 400);
  assert.equal((await fetch(f.backend.endpoint + "/v1/events", { method: "POST", headers, body: "{" })).status, 400);
  assert.equal(f.backend.database.history().length, 0);
});

test("growth uses raw assessment scores, excludes bypass/explanation/ungraded, and filters time", async t => {
  const f = await fixture(t);
  const entries = [event("pass", 1), event("fail", 0.4), event("bypass", null), event("explained", null), event("ungraded", null)];
  const old = event(); old.occurredAt -= 31 * 86400000;
  for (const e of [...entries, old]) await f.request("/v1/events", e);
  const data = await (await f.request("/v1/growth?days=7")).json() as any;
  assert.equal(data.completedChecks, 2); assert.equal(data.totalChecks, 5);
  assert.equal(data.bypassedChecks, 1); assert.equal(data.averageScoreOutOfFive, 3.5);
  assert.equal(data.points.length, 2);
  assert.equal((await (await f.request("/v1/history?limit=2&offset=1")).json() as any).checks.length, 2);
});

test("connection status comes from authenticated heartbeats", async t => {
  const f = await fixture(t);
  assert.equal((await (await f.request("/v1/status")).json() as any).extensionConnected, false);
  await f.request("/v1/heartbeat", {});
  assert.equal((await (await f.request("/v1/status")).json() as any).extensionConnected, true);
});

test("project summaries cover all reviews and project filtering happens before pagination", async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.request("/v1/projects")).json(), { projects: [] });
  assert.equal((await f.request("/v1/projects", undefined, { Authorization: "Bearer wrong" })).status, 401);
  const projectId = "project A&?/#='";
  const a: ReviewEvent[] = [];
  for (let i = 0; i < 55; i++) {
    const row = event(i === 1 ? "bypass" : i === 2 ? "ungraded" : i === 0 ? "fail" : "pass", i === 1 || i === 2 ? null : i === 0 ? 0 : 1);
    row.project = { id: projectId, name: i === 54 ? "Renamed project" : "Same name" };
    row.occurredAt = 1000 + i * 2;
    a.push(row);
    await f.request("/v1/events", row);
    if (i < 25) {
      const b = event("fail", 0.4);
      b.project = { id: "project-b", name: "Same name" }; b.occurredAt = 1001 + i * 2;
      await f.request("/v1/events", b);
    }
  }
  const ungraded = event("ungraded", null);
  ungraded.project = { id: "unassessed", name: "Unassessed" }; ungraded.occurredAt = 2000;
  await f.request("/v1/events", ungraded);
  const sameName = event("fail", 0);
  sameName.project = { id: "distinct-id", name: "Same name" }; sameName.occurredAt = 2001;
  await f.request("/v1/events", sameName);
  await f.request("/v1/events", a[0]);
  const data = await (await f.request("/v1/projects")).json() as { projects: import("../src/dashboard/views").ProjectSummary[] };
  assert.deepEqual(data.projects.map(p => p.id), ["distinct-id", "unassessed", projectId, "project-b"]);
  const project = data.projects.find(p => p.id === projectId)!;
  assert.deepEqual({ ...project, averageScoreOutOfFive: 0 }, {
    id: projectId, name: "Renamed project", lastActivityAt: 1108, totalChecks: 55,
    scoredChecks: 53, unscoredChecks: 2, averageScoreOutOfFive: 0,
  });
  assert.ok(Math.abs(project.averageScoreOutOfFive! - 260 / 53) < 1e-10);
  assert.equal(data.projects.find(p => p.id === "unassessed")!.averageScoreOutOfFive, null);
  assert.equal(data.projects.find(p => p.id === "distinct-id")!.averageScoreOutOfFive, 0);
  const page = await (await f.request("/v1/history?limit=20&offset=20&projectId=" + encodeURIComponent(projectId))).json() as {
    checks: ReviewEvent[]; projectId: string;
  };
  assert.equal(page.projectId, projectId);
  assert.deepEqual(page.checks.map(e => e.eventId), a.slice().reverse().slice(20, 40).map(e => e.eventId));
  const empty = await (await f.request("/v1/history?projectId=unknown")).json() as { checks: ReviewEvent[] };
  assert.deepEqual(empty.checks, []);
  assert.equal((await f.request("/v1/history?projectId=")).status, 400);
  assert.equal((await f.request("/v1/history?projectId=" + "x".repeat(129))).status, 400);
});

test("Home uses all scored concept evidence once per review and keeps recent unscored checks", async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.request("/v1/home")).json(), { recentChecks: [], weakPoints: [] });
  assert.equal((await f.request("/v1/home", undefined, { Authorization: "Bearer wrong" })).status, 401);
  const rows: ReviewEvent[] = [];
  const add = async (concepts: string[], score: number | null, filePath: string | null, outcome: ReviewEvent["outcome"] = "pass") => {
    const e = event(outcome, score); e.concepts = concepts; e.filePath = filePath; e.occurredAt = 1000 + rows.length;
    rows.push(e); await f.request("/v1/events", e); return e;
  };
  await add(["foo", "foo", ""], 0, "src/linked.ts", "fail");
  await add(["foo"], 1, null);
  await add(["bar"], 0.25, "src/bar.ts", "fail");
  await add(["baz"], 0.5, null);
  await add(["strong"], 1, null);
  for (let i = 0; i < 55; i++) await add([], 1, null);
  await add(["ungraded-only", "foo"], null, null, "ungraded");
  await add(["foo"], null, null, "bypass");
  const data = await (await f.request("/v1/home")).json() as import("../src/dashboard/views").HomeSummary;
  assert.deepEqual(data.recentChecks.map(e => e.eventId), rows.slice(-3).reverse().map(e => e.eventId));
  assert.equal(data.recentChecks[0].score, null);
  assert.deepEqual(data.weakPoints.map(w => [w.concept, w.averageScore, w.scoredChecks]),
    [["bar", 0.25, 1], ["foo", 0.5, 2], ["baz", 0.5, 1]]);
  assert.equal(data.weakPoints[1].filePath, "src/linked.ts");
});

test("outbox retains data offline, reloads after restart, and drains concurrent flushes exactly once", async t => {
  const f = await fixture(t);
  const directory = path.join(f.directory, "outbox");
  const box = new DashboardOutbox(directory);
  const a = event(), b = event();
  await Promise.all([box.enqueue(a), box.enqueue(b)]);
  await box.flush(async () => ({ endpoint: "http://127.0.0.1:1", token }));
  assert.equal((await box.pending()).length, 2);
  const restarted = new DashboardOutbox(directory);
  const connection = async () => ({ endpoint: f.backend.endpoint, token });
  await Promise.all([restarted.flush(connection), restarted.flush(connection)]);
  assert.equal((await restarted.pending()).length, 0);
  assert.equal(f.backend.database.history().length, 2);
  assert.ok(restarted.lastSyncedAt);
});

test("disabled sync keeps queued records without sending", async t => {
  const f = await fixture(t); const box = new DashboardOutbox(path.join(f.directory, "outbox"));
  await box.enqueue(event()); await box.flush(async () => null);
  assert.equal((await box.pending()).length, 1); assert.equal(f.backend.database.history().length, 0);
});

test("bad acknowledgements are quarantined while later events sync; hung responses stay pending", async t => {
  const f = await fixture(t); const box = new DashboardOutbox(path.join(f.directory, "outbox"));
  const bad = event(); bad.eventId = "aaa-bad";
  const good = event(); good.eventId = "zzz-good";
  await box.enqueue(bad); await box.enqueue(good);
  let hanging = false;
  const mock = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    if (hanging) return;
    const data = JSON.parse(body);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/heartbeat") { res.end("{}"); return; }
    if (data.eventId === bad.eventId) { res.end(JSON.stringify({ eventId: "wrong" })); return; }
    f.backend.database.insert(data); res.end(JSON.stringify({ eventId: data.eventId }));
  });
  await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const endpoint = "http://127.0.0.1:" + (mock.address() as import("node:net").AddressInfo).port;
  await box.flush(async () => ({ endpoint, token }));
  assert.equal((await box.pending()).length, 0);
  const rejected = await box.quarantined(); assert.equal(rejected.length, 1);
  assert.match(rejected[0].file, /aaa-bad/); assert.match(rejected[0].reason, /acknowledge/);
  assert.deepEqual(f.backend.database.history(), [good]);
  await box.enqueue(event());
  hanging = true;
  const start = Date.now(); await box.flush(async () => ({ endpoint, token }));
  assert.ok(Date.now() - start < 4500); assert.equal((await box.pending()).length, 1);
});

test("corrupt JSON, invalid schemas, and HTTP 409 never block later events and remain inspectable after restart", async t => {
  const f = await fixture(t); const directory = path.join(f.directory, "outbox");
  const box = new DashboardOutbox(directory);
  const original = event(); original.eventId = "ccc-conflict";
  f.backend.database.insert(original);
  await box.enqueue({ ...original, answer: "different answer" });
  await fs.writeFile(path.join(directory, "aaa-corrupt.json"), "{broken");
  await fs.writeFile(path.join(directory, "bbb-schema.json"), JSON.stringify({ schemaVersion: 99 }));
  const good = event(); good.eventId = "zzz-valid"; await box.enqueue(good);
  const connect = async () => ({ endpoint: f.backend.endpoint, token });
  await box.flush(connect);
  assert.equal((await box.pending()).length, 0); assert.equal(f.backend.database.history().length, 2);
  const restarted = new DashboardOutbox(directory); const rejected = await restarted.quarantined();
  assert.equal(rejected.length, 3); assert.ok(rejected.some(r => r.reason.includes("409")));
  assert.ok(rejected.some(r => r.reason.includes("Invalid queued JSON")));
  assert.ok(rejected.some(r => r.reason.includes("Invalid queued dashboard event")));
  for (const r of rejected) assert.ok((await fs.readFile(path.join(directory, "quarantine", r.file), "utf8")).length);
  await restarted.flush(connect); assert.equal(f.backend.database.history().length, 2);
  assert.equal((await restarted.quarantined()).length, 3);
});

test("authentication errors retain events for re-pairing instead of quarantining them", async t => {
  const f = await fixture(t); const box = new DashboardOutbox(path.join(f.directory, "outbox"));
  await box.enqueue(event()); await box.flush(async () => ({ endpoint: f.backend.endpoint, token: "wrong" }));
  assert.equal((await box.pending()).length, 1); assert.equal((await box.quarantined()).length, 0);
  await box.flush(async () => ({ endpoint: f.backend.endpoint, token }));
  assert.equal((await box.pending()).length, 0); assert.equal(f.backend.database.history().length, 1);
});

test("protocol refuses external endpoints, absolute paths, and scores on bypasses", () => {
  for (const url of ["https://example.com", "http://localhost:80", "http://127.0.0.1/path", "http://user:pass@127.0.0.1"]) assert.throws(() => localEndpoint(url));
  assert.equal(isReviewEvent(event("bypass", 1)), false);
  const e = event(); e.filePath = "/Users/example/project/file.ts"; assert.equal(isReviewEvent(e), false);
  e.filePath = "../outside.ts"; assert.equal(isReviewEvent(e), false);
});

test("reviews may omit git, and commit events reject absolute paths and credentialed remotes", () => {
  const plain = event();
  assert.equal(isReviewEvent(plain), true);
  const withGit = event();
  withGit.git = { branch: "main", commit: "a".repeat(40), remote: "https://github.com/example/app.git", dirty: true };
  assert.equal(isReviewEvent(withGit), true);
  withGit.git = { ...withGit.git, remote: "https://user:secret@github.com/example/app.git" };
  assert.equal(isReviewEvent(withGit), false);
  const commit = {
    schemaVersion: 1 as const, type: "commit.recorded" as const, eventId: "commit-1", installationId: "test-install",
    occurredAt: Date.now(), project: { id: "project-1", name: "Example" }, commit: "b".repeat(40), parent: "a".repeat(40),
    parentAt: Date.now() - 1000, branch: "main", subject: "Add reader", files: ["src/app.ts"],
  };
  assert.equal(isCommitEvent(commit), true);
  assert.equal(isCommitEvent({ ...commit, files: ["C:/secret/app.ts"] }), false);
});

test("a commit is covered only when a passing check on the same file landed before it", async t => {
  const f = await fixture(t);
  const parentAt = 1_000;
  const commitAt = 3_000;
  const review = event("pass", 1);
  review.filePath = "src/app.ts";
  review.occurredAt = 2_000;
  review.project = { id: "project-1", name: "Example" };
  assert.equal((await f.request("/v1/events", review)).status, 200);
  const covered = {
    schemaVersion: 1, type: "commit.recorded", eventId: "commit-covered", installationId: "test-install",
    occurredAt: commitAt, project: review.project, commit: "c".repeat(40), parent: "a".repeat(40),
    parentAt, branch: "main", subject: "Covered change", files: ["src/app.ts", "README.md"],
  };
  const unchecked = {
    ...covered, eventId: "commit-open", commit: "d".repeat(40), occurredAt: 4_000, subject: "Unchecked change",
    files: ["src/other.ts"],
  };
  assert.equal((await f.request("/v1/events", covered)).status, 200);
  assert.equal((await f.request("/v1/events", unchecked)).status, 200);
  const page = await (await f.request("/v1/commits?projectId=project-1")).json() as { commits: { commit: string; coverage: string; uncovered: string[] }[] };
  const coveredRow = page.commits.find(row => row.commit === covered.commit);
  const openRow = page.commits.find(row => row.commit === unchecked.commit);
  assert.equal(coveredRow?.coverage, "covered");
  assert.deepEqual(coveredRow?.uncovered, []);
  assert.equal(openRow?.coverage, "unchecked");
  assert.deepEqual(openRow?.uncovered, ["src/other.ts"]);
});

test("extension capture is opt-in and persists question details without source code or absolute paths", async t => {
  const f = await fixture(t); const store = new Map<string, unknown>();
  const storage = path.join(f.directory, "extension");
  const context = { globalStorageUri: { fsPath: storage, toString: () => storage },
    globalState: { get: (k: string) => store.get(k), update: async (k: string, v: unknown) => { store.set(k, v); } },
    secrets: { get: async () => undefined } } as any;
  const e = event();
  const input = {
    eventId: e.eventId, timestamp: e.occurredAt, concepts: e.concepts, question: e.question, answer: e.answer,
    feedback: e.feedback, misconception: "", outcome: e.outcome, score: e.score, source: e.source, mode: e.mode,
    filePath: "/private/project/app.ts", retries: 0,
  };
  settings.set("comprehensionGuard.desktopSyncEnabled", false);
  await recordReview(context, input);
  await assert.rejects(fs.readdir(storage));
  settings.set("comprehensionGuard.desktopSyncEnabled", true);
  t.after(() => settings.delete("comprehensionGuard.desktopSyncEnabled"));
  await recordReview(context, input);
  const files = await fs.readdir(path.join(storage, "dashboard-outbox"));
  const saved = JSON.parse(await fs.readFile(path.join(storage, "dashboard-outbox", files[0]), "utf8"));
  assert.equal(saved.filePath, null); assert.equal(saved.question, e.question);
  assert.equal(saved.project.name, "Unassigned"); assert.equal(saved.score, 1);
});

test("ordinary quiz captures scores, walkthrough bypass is unscored, and new questions get distinct IDs", async t => {
  const f = await fixture(t); resetStub();
  settings.set("comprehensionGuard.desktopSyncEnabled", true);
  settings.set("comprehensionGuard.provider", "ollama");
  settings.set("comprehensionGuard.gradingMode", "multiple-choice");
  const context = Object.assign(fakeContext(), { globalStorageUri: { fsPath: path.join(f.directory, "extension"), toString: () => "test-storage" } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => String(input).startsWith("http://127.0.0.1:11434")
    ? new Response(JSON.stringify({ message: { content: JSON.stringify(MCQ_QUESTION) } }), { headers: { "Content-Type": "application/json" } })
    : realFetch(input, init);
  t.after(() => { globalThis.fetch = realFetch; resetStub(); });
  const gate = runComprehensionGate("function total() { return 6; }", context as never, "javascript", { source: "agent" });
  const wait = async (predicate: () => boolean) => {
    const start = Date.now(); while (!predicate()) { if (Date.now() - start > 2000) throw new Error("Quiz did not open"); await new Promise(r => setTimeout(r, 5)); }
  };
  await wait(() => panels.length === 1); panels[0].fromWebview({ type: "ready" });
  await wait(() => panels[0].questions().length === 1);
  panels[0].fromWebview({ type: "submit", selectedIndex: 1 });
  await wait(() => panels[0].feedback().some(item => (item as { passed?: boolean }).passed === true));
  panels[0].fromWebview({ type: "next_question" });
  assert.equal(await gate, true);
  const session = runSession(context as never, { snippet: "return 6;", questions: [MCQ_QUESTION as GeneratedQuestion] });
  await wait(() => panels.length === 2); panels[1].fromWebview({ type: "ready" });
  await wait(() => panels[1].questions().length === 1); panels[1].fromWebview({ type: "bypass" });
  assert.equal(await session, true);
  const box = new DashboardOutbox(path.join(context.globalStorageUri.fsPath, "dashboard-outbox"));
  const reviewCount = async () => {
    let count = 0;
    for (const name of await box.pending()) {
      const saved = JSON.parse(await fs.readFile(path.join(box.directory, name), "utf8")) as { type?: string };
      if (saved.type === "review.recorded") count += 1;
    }
    return count;
  };
  const followupGate = runComprehensionGate("function total() { return 6; }", context as never, "javascript", { source: "agent" });
  await wait(() => panels.length === 3); panels[2].fromWebview({ type: "ready" });
  await wait(() => panels[2].questions().length === 1); panels[2].fromWebview({ type: "explain" });
  const start = Date.now();
  while (await reviewCount() !== 3) {
    if (Date.now() - start > 2000) throw new Error("Explanation record was not queued");
    await new Promise(r => setTimeout(r, 5));
  }
  await new Promise(r => setImmediate(r));
  panels[2].fromWebview({ type: "next_question" });
  await wait(() => panels[2].questions().length === 2);
  panels[2].fromWebview({ type: "submit", selectedIndex: 1 });
  await wait(() => panels[2].feedback().some(item => (item as { passed?: boolean }).passed === true));
  panels[2].fromWebview({ type: "next_question" });
  assert.equal(await followupGate, true);
  await box.flush(async () => ({ endpoint: f.backend.endpoint, token }));
  const history = f.backend.database.history(); assert.equal(history.length, 4);
  assert.equal(new Set(history.map(e => e.eventId)).size, 4);
  const graded = history.find(e => e.outcome === "pass")!;
  assert.equal(graded.score, 1); assert.equal(graded.answer, "6");
  assert.equal(history.find(e => e.outcome === "bypass")!.score, null);
  assert.equal(history.find(e => e.outcome === "explained")!.score, null);
  assert.equal(history.find(e => e.outcome === "explained")!.feedback, "Explanation requested.");
  assert.equal(f.backend.database.growth(null).completedChecks, 2);
});

async function waitUntil(predicate: () => boolean) {
  const start = Date.now();
  while (!predicate()) { if (Date.now() - start > 2500) throw new Error("Quiz action timed out"); await new Promise(r => setTimeout(r, 5)); }
}

test("disabled desktop sync does not inspect dashboard storage or disrupt local recording", async () => {
  resetStub();
  settings.set("comprehensionGuard.desktopSyncEnabled", false);
  const context = fakeContext();
  Object.defineProperty(context, "globalStorageUri", {
    get() { throw new Error("Desktop storage must not be inspected while sync is off"); },
  });
  await recordReview(context as never, {
    eventId: "disabled-review", timestamp: Date.now(), concepts: [], question: "Local check",
    answer: "", feedback: "", misconception: "", outcome: "ungraded", score: null,
    source: "paste", mode: "fallback", retries: 0,
  });
  await recordMastery(context as never, {
    concept: "test", mastery: 0.5, elo: 1000, attempts: 1, lastSeen: Date.now(),
  });
  assert.equal(context.store.size, 0);
});

for (const reason of ["generation failed", "missing-key"]) {
  for (const action of ["submit", "bypass", "cancel", "explain"] as const) {
    test("fallback " + reason + " / " + action + " reaches History without a score or mastery update", async t => {
      const f = await fixture(t); resetStub(); clearQuestionCache();
      settings.set("comprehensionGuard.desktopSyncEnabled", true);
      const context = Object.assign(fakeContext(), {
        globalStorageUri: { fsPath: path.join(f.directory, "extension"), toString: () => "fallback-storage" },
      });
      t.after(() => { resetStub(); });
      const failure = Object.assign(new Error(reason), { code: reason });
      const gate = runComprehensionGate("function total() { return 6; }", context as never, "javascript", {
        source: "paste", shape: "general", groupId: "fallback-paste", prepared: Promise.reject(failure),
      });
      await waitUntil(() => panels.length === 1); panels[0].fromWebview({ type: "ready" });
      await waitUntil(() => panels[0].questions().length === 1);
      assert.match(String(panels[0].questions()[0].questionText), /Local explanation check \(not graded\)/);
      if (action === "submit") {
        panels[0].fromWebview({ type: "submit", answer: "Short" });
        await waitUntil(() => panels[0].feedback().length > 0);
        assert.equal(panels[0].disposed, false);
        assert.equal(f.backend.database.history().length, 0);
      }
      const answer = action === "submit" ? "This function returns the number six to its caller." : "";
      panels[0].fromWebview({ type: action, answer });
      assert.equal(await gate, action !== "cancel");
      const box = new DashboardOutbox(path.join(context.globalStorageUri.fsPath, "dashboard-outbox"));
      await box.flush(async () => ({ endpoint: f.backend.endpoint, token }));
      const history = f.backend.database.history();
      assert.equal(history.length, 1);
      assert.equal(history[0].mode, "fallback");
      assert.equal(history[0].outcome, action === "submit" || action === "cancel" ? "ungraded" : action === "explain" ? "explained" : "bypass");
      assert.equal(history[0].score, null);
      assert.equal(history[0].answer, answer);
      assert.equal(history[0].source, "paste");
      assert.equal(history[0].groupId, "fallback-paste");
      assert.equal(context.store.get("comprehensionGuard.conceptMastery"), undefined);
      assert.equal(f.backend.database.growth(null).completedChecks, 0);
      assert.equal((await box.quarantined()).length, 0);
      panels[0].dispose();
    });
  }
}

async function captureFixture(t: import("node:test").TestContext, first: GeneratedQuestion) {
  const f = await fixture(t); resetStub(); clearQuestionCache();
  settings.set("comprehensionGuard.desktopSyncEnabled", true);
  settings.set("comprehensionGuard.provider", "ollama");
  settings.set("comprehensionGuard.gradingMode", "multiple-choice");
  const context = Object.assign(fakeContext(), { globalStorageUri: { fsPath: path.join(f.directory, "extension"), toString: () => "test-storage" } });
  const realFetch = globalThis.fetch; let generated = 0;
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith("http://127.0.0.1:11434")) return realFetch(input, init);
    const content = String(init?.body).includes("strict, impartial grader") ? judgeJson(["fail", "pass"])
      : generated++ === 0 ? first : MCQ_QUESTION;
    return new Response(JSON.stringify({ message: { content: JSON.stringify(content) } }), { headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = realFetch; vscodeWindow.visibleTextEditors.length = 0; resetStub(); });
  const box = new DashboardOutbox(path.join(context.globalStorageUri.fsPath, "dashboard-outbox"));
  return { ...f, context, box, sync: () => box.flush(async () => ({ endpoint: f.backend.endpoint, token })) };
}

function debugEditor(original: string) {
  let text = original;
  const editor = {
    document: {
      uri: { fsPath: "/project/app.ts" },
      getText: () => text,
      get lineCount() { return Math.max(1, text.split("\n").length); },
      lineAt(line: number) {
        const value = text.split("\n")[line] ?? "";
        return { range: { end: new Position(line, value.length) } };
      },
      positionAt: (index: number) => new Position(0, index),
    },
    edit: async (callback: (builder: {
      replace: (range: unknown, value: string) => void;
      insert: (position: unknown, value: string) => void;
      delete: (range: unknown) => void;
    }) => void) => {
      callback({
        replace: (_range, value) => { text = value; },
        insert: (_position, value) => { text += value; },
        delete: () => { text = ""; },
      });
      return true;
    },
  };
  vscodeWindow.visibleTextEditors.push(editor); return editor;
}

const original = "function total() { return 6; }";
const orderingQuestion: GeneratedQuestion = { ...MCQ_QUESTION, kind: "ordering", question: "Order these steps", items: ["one", "two", "three"], correctOrder: [0, 1, 2] };
const debugQuestion: GeneratedQuestion = {
  ...MCQ_QUESTION,
  kind: "debug",
  question: "Restore the result",
  buggyCode: "function total() { return 5; }",
  debugCases: [
    { id: "c1", fn: "total", args: [], expected: 6, explanation: "Check the value total returns." },
    { id: "c2", fn: "total", args: [], expected: 6, explanation: "The returned number is the whole result." },
  ],
  criteria: [
    { id: "c1", text: "Check the value total returns.", hint: "Check the value total returns.", critical: true },
    { id: "c2", text: "The returned number is the whole result.", hint: "The returned number is the whole result.", critical: true },
  ],
};

for (const [question, submit, expectedScore] of [
  [MCQ_QUESTION, { type: "submit", selectedIndex: 0 }, 0],
  [orderingQuestion, { type: "submit", order: [0, 2, 1] }, 2 / 3],
  [FREE_TEXT_QUESTION, { type: "submit", answer: "It concatenates the items into a string." }, 0.5],
  [debugQuestion, { type: "submit" }, 0],
] as [GeneratedQuestion, Record<string, unknown> & { type: string }, number][]) {
  test(`${question.kind}: wrong answer then Next Question preserves failure, score, and memory before passing`, async t => {
    const f = await captureFixture(t, question);
    const editor = question.kind === "debug" ? debugEditor(original) : undefined;
    const gate = runComprehensionGate(original, f.context as never, "javascript", { source: "agent", filePath: "/project/app.ts" });
    await waitUntil(() => panels.length === 1); panels[0].fromWebview({ type: "ready" });
    await waitUntil(() => panels[0].questions().length === 1); panels[0].fromWebview(submit);
    if (question.kind === "multiple-choice") {
      await waitUntil(() => panels[0].feedback().length > 0);
      assert.deepEqual((panels[0].questions().at(-1) as { eliminated?: number[] }).eliminated, [0]);
    } else {
      await waitUntil(() => panels[0].feedback().length > 0);
      panels[0].fromWebview({ type: "next_question" });
      await waitUntil(() => panels[0].questions().length === 2);
      // Flush before the next answer: the failed question must already be durable.
      await f.sync();
      const failed = f.backend.database.history(); assert.equal(failed.length, 1);
      assert.equal(failed[0].outcome, "fail"); assert.equal(failed[0].score, expectedScore);
    }
    if (editor) assert.equal(editor.document.getText(), original);
    panels[0].fromWebview({ type: "submit", selectedIndex: 1 });
    await waitUntil(() => panels[0].feedback().some(item => (item as { passed?: boolean }).passed === true));
    panels[0].fromWebview({ type: "next_question" });
    assert.equal(await gate, true);
    await f.sync(); const history = f.backend.database.history();
    if (question.kind === "multiple-choice") {
      assert.equal(history.length, 1);
      assert.equal(history[0].outcome, "pass");
      assert.equal(history[0].score, 0.5);
      assert.equal(getStats(f.context as never).passRate, 1);
    } else {
      assert.equal(history.length, 2);
      assert.notEqual(history[0].eventId, history[1].eventId);
      assert.equal(f.backend.database.growth(null).completedChecks, 2);
      assert.equal(getStats(f.context as never).passRate, 0.5);
    }
  });
}

test("debug question plants a bug when the generated code is not in the file", async t => {
  const f = await captureFixture(t, debugQuestion);
  const editor = debugEditor("");
  const gate = runComprehensionGate(original, f.context as never, "javascript", { source: "agent", filePath: "/project/app.ts" });
  await waitUntil(() => panels.length === 1);
  panels[0].fromWebview({ type: "ready" });
  await waitUntil(() => editor.document.getText() === debugQuestion.buggyCode || panels[0].feedback().length > 0);
  assert.equal(editor.document.getText(), debugQuestion.buggyCode);
  assert.equal(panels[0].questions().at(-1)?.kind, "debug");
  panels[0].fromWebview({ type: "cancel" });
  assert.equal(await gate, false);
  assert.equal(editor.document.getText(), "");
});

for (const action of ["cancel", "bypass", "explain"] as const) {
  test(`walkthrough debug ${action} is recorded locally and in dashboard without affecting mastery`, async t => {
    const f = await captureFixture(t, debugQuestion); const editor = debugEditor(original);
    const session = runSession(f.context as never, { snippet: original, filePath: "/project/app.ts", questions: [debugQuestion] });
    await waitUntil(() => panels.length === 1); panels[0].fromWebview({ type: "ready" });
    await waitUntil(() => panels[0].questions().length === 1); panels[0].fromWebview({ type: "submit" });
    await waitUntil(() => panels[0].feedback().length > 0); panels[0].fromWebview({ type: action });
    assert.equal(await session, action !== "cancel"); assert.equal(editor.document.getText(), original);
    await f.sync(); const [received] = f.backend.database.history();
    const expected = action === "cancel" ? "ungraded" : action === "explain" ? "explained" : "bypass";
    assert.equal(received.outcome, expected); assert.equal(received.score, null);
    const attempts = f.context.store.get("comprehensionGuard.attempts") as any[];
    assert.equal(attempts.length, 1); assert.equal(attempts[0].outcome, expected);
    assert.equal(f.context.store.get("comprehensionGuard.conceptMastery"), undefined);
    assert.equal(getStats(f.context as never).total, 0);
  });
}

test("dashboard runtime guard explains unsupported Node versions", () => {
  const { assertDashboardRuntime } = require("../scripts/check-dashboard-runtime.cjs");
  for (const version of ["20.19.0", "22.12.0"]) assert.throws(() => assertDashboardRuntime(version), /requires Node.js 22.13 or newer/);
  for (const version of ["22.13.0", "22.22.0", "24.0.0"]) assert.doesNotThrow(() => assertDashboardRuntime(version));
});

test("unavailable grading followed by a successful retry keeps distinct, consistent history records", async t => {
  const f = await captureFixture(t, FREE_TEXT_QUESTION as GeneratedQuestion);
  const route = globalThis.fetch; let gradingAvailable = false;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("http://127.0.0.1:11434") && String(init?.body).includes("strict, impartial grader")) {
      const content = gradingAvailable ? JSON.stringify(judgeJson(["pass", "pass"])) : "not valid grading JSON";
      return new Response(JSON.stringify({ message: { content } }), { headers: { "Content-Type": "application/json" } });
    }
    return route(input, init);
  };
  const gate = runComprehensionGate(original, f.context as never, "javascript", { source: "agent" });
  await waitUntil(() => panels.length === 1); panels[0].fromWebview({ type: "ready" });
  await waitUntil(() => panels[0].questions().length === 1);
  const submit = { type: "submit", answer: "It returns six by adding the numbers together." };
  panels[0].fromWebview(submit);
  await waitUntil(() => (f.context.store.get("comprehensionGuard.attempts") as any[] | undefined)?.length === 1);
  await waitUntil(() => panels[0].feedback().length > 0);
  await f.sync();
  const [ungraded] = f.backend.database.history();
  assert.equal(ungraded.outcome, "ungraded"); assert.equal(ungraded.score, null);
  assert.equal(f.context.store.get("comprehensionGuard.conceptMastery"), undefined);
  gradingAvailable = true; panels[0].fromWebview(submit);
  await waitUntil(() => panels[0].feedback().some(item => (item as { passed?: boolean }).passed === true));
  panels[0].fromWebview({ type: "next_question" });
  assert.equal(await gate, true);
  await f.sync(); const history = f.backend.database.history(); assert.equal(history.length, 2);
  assert.equal(history[0].outcome, "pass"); assert.notEqual(history[0].eventId, ungraded.eventId);
  assert.equal((await f.box.quarantined()).length, 0);
  const attempts = f.context.store.get("comprehensionGuard.attempts") as any[];
  assert.equal(attempts[0].outcome, "ungraded"); assert.equal(attempts[0].score, undefined);
  assert.equal(getStats(f.context as never).total, 1);
});

test("failed follow-up generation leaves the wrong answer unrecorded", async t => {
  const f = await captureFixture(t, FREE_TEXT_QUESTION as GeneratedQuestion);
  const gate = runComprehensionGate(original, f.context as never, "javascript", { source: "agent" });
  await waitUntil(() => panels.length === 1); panels[0].fromWebview({ type: "ready" });
  await waitUntil(() => panels[0].questions().length === 1);
  panels[0].fromWebview({ type: "submit", answer: "It concatenates the items into a string." });
  await waitUntil(() => panels[0].feedback().length > 0);
  const route = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("http://127.0.0.1:11434")) return new Response("bad request", { status: 400 });
    return route(input, init);
  };
  panels[0].fromWebview({ type: "next_question" });
  await waitUntil(() => panels[0].feedback().some(m => String((m as { message?: string }).message ?? "").includes("Could not generate")));
  assert.equal(panels[0].questions().length, 1);
  await f.sync();
  assert.equal(f.backend.database.history().length, 0);
  assert.equal((f.context.store.get("comprehensionGuard.attempts") as unknown[] | undefined)?.length ?? 0, 0);
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith("http://127.0.0.1:11434")) return route(input, init);
    return new Response(JSON.stringify({ message: { content: JSON.stringify(MCQ_QUESTION) } }), { headers: { "Content-Type": "application/json" } });
  };
  panels[0].fromWebview({ type: "next_question" });
  await waitUntil(() => panels[0].questions().length === 2);
  await f.sync();
  assert.equal(f.backend.database.history().length, 1);
  assert.equal(f.backend.database.history()[0].outcome, "fail");
  panels[0].fromWebview({ type: "submit", selectedIndex: 1 });
  await waitUntil(() => panels[0].feedback().some(item => (item as { passed?: boolean }).passed === true));
  panels[0].fromWebview({ type: "next_question" });
  assert.equal(await gate, true);
});

test("mastery keeps the newer row, edges replace a file, and a group reports coverage", async t => {
  const f = await fixture(t);
  const older = {
    schemaVersion: 1 as const, type: "mastery.updated" as const, eventId: "mastery-one", installationId: "test-install",
    occurredAt: 10, concept: "recursion", mastery: 0.2, elo: 1000, attempts: 1, lastSeen: 10,
  };
  const newer = { ...older, eventId: "mastery-two", occurredAt: 20, mastery: 0.6, elo: 1040, attempts: 2, lastSeen: 20 };
  assert.equal((await f.request("/v1/events", older)).status, 200);
  assert.equal((await f.request("/v1/events", newer)).status, 200);
  assert.equal((await f.request("/v1/events", older)).status, 200);
  const concepts = (await (await f.request("/v1/mastery")).json() as { concepts: { mastery: number }[] }).concepts;
  assert.equal(concepts.length, 1);
  assert.equal(concepts[0].mastery, 0.6);
  const edges = {
    schemaVersion: 1 as const, type: "file.edges" as const, eventId: "edges-one", installationId: "test-install",
    occurredAt: 30, fromPath: "src/a.ts", edges: [{ toPath: "src/b.ts", kind: "call" as const }],
  };
  assert.equal((await f.request("/v1/events", edges)).status, 200);
  assert.equal((await f.request("/v1/events", { ...edges, eventId: "edges-two", occurredAt: 31, edges: [] })).status, 200);
  assert.deepEqual((await (await f.request("/v1/files/edges")).json() as { edges: unknown[] }).edges, []);
  const group = randomUUID();
  const pass = event("pass", 1); pass.groupId = group;
  const fail = event("fail", 0); fail.groupId = group;
  await f.request("/v1/events", pass); await f.request("/v1/events", fail);
  const grouped = (await (await f.request("/v1/checks")).json() as { checks: { groupId: string; asked: number; passed: number }[] }).checks;
  const row = grouped.find(item => item.groupId === group);
  assert.equal(row?.asked, 2); assert.equal(row?.passed, 1);
});

function settingsEvent(updatedAt: number, patch: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1, type: "settings.updated", eventId: "settings", installationId: "test-install",
    occurredAt: updatedAt, updatedAt, enabled: true, charThreshold: 200, minAnswerLength: 15,
    provider: "openai", model: "", gradingMode: "free-text", nonCriticalPassFraction: 0.5,
    mode: "auto", walkthroughFileThreshold: 7, walkthroughLineThreshold: 500, maxFollowups: 3,
    agentPause: true, checkPreset: "standard", preferredLanguage: "", strictness: "standard",
    examDate: "", interviewDate: "", ...patch,
  };
}

test("settings keep the newest bag and reject an invalid preset or threshold", async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.request("/v1/settings")).json(), { settings: null });
  const invalidPreset = settingsEvent(1000, { checkPreset: "ultra" });
  const invalidThreshold = settingsEvent(1000, { charThreshold: 0 });
  assert.equal((await f.request("/v1/events", invalidPreset)).status, 400);
  assert.equal((await f.request("/v1/events", invalidThreshold)).status, 400);
  assert.equal(f.backend.database.settings(), null);
  const newer = settingsEvent(2000, { charThreshold: 80, checkPreset: "deep" });
  const older = settingsEvent(1000, { charThreshold: 9, checkPreset: "quick" });
  assert.equal((await f.request("/v1/events", newer)).status, 200);
  assert.equal((await f.request("/v1/events", older)).status, 200);
  const body = await (await f.request("/v1/settings")).json() as { settings: { updatedAt: number; charThreshold: number; checkPreset: string } };
  assert.equal(body.settings.updatedAt, 2000);
  assert.equal(body.settings.charThreshold, 80);
  assert.equal(body.settings.checkPreset, "deep");
});

test("extension applies a newer desktop settings bag without echoing it", async t => {
  const f = await fixture(t);
  resetStub();
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => { for (const item of subscriptions) item.dispose(); resetStub(); });
  const stored = settingsEvent(5_000_000_000_000, {
    charThreshold: 80, checkPreset: "deep", strictness: "strict",
    preferredLanguage: "python", examDate: "2026-12-01", model: "claude-sonnet",
  });
  assert.equal((await f.request("/v1/events", stored)).status, 200);
  const storage = path.join(f.directory, "extension");
  const store = new Map<string, unknown>();
  store.set("comprehensionGuard.desktopEndpoint", f.backend.endpoint);
  settings.set("comprehensionGuard.desktopSyncEnabled", true);
  settings.set("comprehensionGuard.checkPreset", "quick");
  settings.set("comprehensionGuard.charThreshold", 200);
  const context = {
    subscriptions,
    globalStorageUri: { fsPath: storage, toString: () => storage },
    globalState: {
      get: (key: string, fallback?: unknown) => store.has(key) ? store.get(key) : fallback,
      update: async (key: string, value: unknown) => { store.set(key, value); },
    },
    secrets: { get: async (key: string) => key === "comprehensionGuard.desktopToken" ? token : undefined },
  };
  registerDashboardSync(context as never);
  const start = Date.now();
  while (settings.get("comprehensionGuard.checkPreset") !== "deep" || store.get("comprehensionGuard.profile") == null) {
    if (Date.now() - start > 2000) throw new Error("Desktop settings were not applied");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(settings.get("comprehensionGuard.charThreshold"), 80);
  assert.equal(settings.get("comprehensionGuard.model"), "claude-sonnet");
  assert.equal(settings.get("comprehensionGuard.strictness"), "strict");
  assert.equal(settings.get("comprehensionGuard.preferredLanguage"), "python");
  assert.equal(settings.get("comprehensionGuard.desktopSyncEnabled"), true);
  const profile = store.get("comprehensionGuard.profile") as { examDate?: string; strictness?: string; preferredLanguage?: string };
  assert.equal(profile.examDate, "2026-12-01");
  assert.equal(profile.strictness, "strict");
  assert.equal(profile.preferredLanguage, "python");
  let pending: string[] = [];
  try { pending = await fs.readdir(path.join(storage, "dashboard-outbox")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  assert.deepEqual(pending.filter(name => name.endsWith(".json")), []);
});

test("goblin rank promotes from checks, ignores a quiet week, and demotes after two missed weeks", async t => {
  const f = await fixture(t);
  const t1 = Date.UTC(2026, 0, 5);
  const t2 = t1 + 8 * 86400000;
  const t3 = t1 + 15 * 86400000;
  assert.notEqual(weekKey(t1), weekKey(t2));
  const mastery = {
    schemaVersion: 1 as const, type: "mastery.updated" as const, eventId: "mastery-rank", installationId: "test-install",
    occurredAt: t1, concept: "control-flow", mastery: 0.5, elo: 1000, attempts: 2, lastSeen: t1,
  };
  f.backend.database.insert(mastery);
  const pass = (id: string, group: string) => {
    const row = event("pass", 1);
    row.eventId = id; row.groupId = group; row.occurredAt = t1; row.source = "agent";
    return row;
  };
  f.backend.database.insert(pass("rank-a", "group-a"));
  f.backend.database.insert(pass("rank-b", "group-b"));
  assert.equal(f.backend.database.rank(t1).stage, "squire");
  const quiet = f.backend.database.rank(t2);
  assert.equal(quiet.stage, "squire");
  assert.equal(quiet.frozen, true);
  const bypass = event("bypass", null);
  bypass.eventId = "rank-c"; bypass.groupId = "group-c"; bypass.occurredAt = t2;
  f.backend.database.insert(bypass);
  assert.equal(f.backend.database.rank(t2).stage, "squire");
  const later = event("bypass", null);
  later.eventId = "rank-d"; later.groupId = "group-d"; later.occurredAt = t3;
  f.backend.database.insert(later);
  assert.equal(f.backend.database.rank(t3).stage, "peasant");
});

test("map marks a strong file understood and a weak file not yet", async t => {
  const f = await fixture(t);
  const now = Date.UTC(2026, 2, 1);
  const file = (path: string, concept: string) => ({
    schemaVersion: 1 as const, type: "file.updated" as const, eventId: "file-" + path, installationId: "test-install",
    occurredAt: now, path, concepts: [concept], topic: path, passed: true, aiWritten: true, core: true,
    complexity: 1, centrality: 0.5, updatedAt: now,
  });
  const mastery = (concept: string, value: number) => ({
    schemaVersion: 1 as const, type: "mastery.updated" as const, eventId: "mastery-" + concept, installationId: "test-install",
    occurredAt: now, concept, mastery: value, elo: 1000, attempts: 1, lastSeen: now,
  });
  f.backend.database.insert(file("src/strong.ts", "control-flow"));
  f.backend.database.insert(file("src/weak.ts", "recursion"));
  f.backend.database.insert(mastery("control-flow", 0.9));
  f.backend.database.insert(mastery("recursion", 0.2));
  f.backend.database.insert({
    schemaVersion: 1, type: "file.edges", eventId: "edges-strong", installationId: "test-install",
    occurredAt: now, fromPath: "src/strong.ts", edges: [{ toPath: "src/weak.ts", kind: "call" }],
  });
  const map = f.backend.database.map(now);
  const strong = map.files.find(row => row.path === "src/strong.ts");
  const weak = map.files.find(row => row.path === "src/weak.ts");
  assert.equal(strong?.status, "understood");
  assert.equal(weak?.status, "not-yet");
  assert.equal(map.edges.length, 1);
  assert.equal((await (await f.request("/v1/map")).json() as { files: { path: string }[] }).files.length, 2);
});

test("setup can be saved before the extension connects and keys stay out of the status response", async t => {
  const f = await fixture(t);
  const empty = await (await f.request("/v1/setup")).json() as { setup: unknown; keys: { openai: boolean } };
  assert.equal(empty.setup, null);
  assert.equal(empty.keys.openai, false);
  const setup = {
    updatedAt: Date.now(), completed: true, skipped: false, installHooks: false,
    enabled: true, charThreshold: 200, minAnswerLength: 15, provider: "openai", model: "",
    gradingMode: "free-text", nonCriticalPassFraction: 0.5, maxFollowups: 3, checkPreset: "standard",
    preferredLanguage: "python", strictness: "standard", examDate: "", interviewDate: "",
  };
  const saved = await f.request("/v1/setup", setup);
  assert.equal(saved.status, 200);
  const key = await f.request("/v1/setup/key", { provider: "openai", key: "sk-test-setup-key" });
  assert.equal(key.status, 200);
  const status = await (await f.request("/v1/setup")).json() as { setup: { provider: string }; keys: { openai: boolean } };
  assert.equal(status.setup.provider, "openai");
  assert.equal(status.keys.openai, true);
  assert.equal(JSON.stringify(status).includes("sk-test-setup-key"), false);
  const secrets = await (await f.request("/v1/setup/secrets")).json() as { keys: { openai: string } };
  assert.equal(secrets.keys.openai, "sk-test-setup-key");
  const settings = await (await f.request("/v1/settings")).json() as { settings: { provider: string; preferredLanguage: string } | null };
  assert.equal(settings.settings?.provider, "openai");
  assert.equal(settings.settings?.preferredLanguage, "python");
  const keyFile = path.join(f.directory, "provider-keys.json");
  assert.equal((await fs.readFile(keyFile, "utf8")).includes("sk-test-setup-key"), true);
});

test("a spaced-review multiple-choice miss keeps the struck option and scores the retry", async t => {
  const f = await captureFixture(t, MCQ_QUESTION as GeneratedQuestion);
  const session = runSession(f.context as never, {
    snippet: original, filePath: "/project/app.ts", questions: [MCQ_QUESTION as GeneratedQuestion],
    source: "recall", recall: true, topic: "src/app.ts:total",
  });
  await waitUntil(() => panels.length === 1); panels[0].fromWebview({ type: "ready" });
  await waitUntil(() => panels[0].questions().length === 1);
  panels[0].fromWebview({ type: "submit", selectedIndex: 0 });
  await waitUntil(() => panels[0].questions().length === 2);
  assert.deepEqual((panels[0].questions().at(-1) as { eliminated?: number[] }).eliminated, [0]);
  assert.equal(panels[0].feedback().some(item => String((item as { message?: string }).message ?? "").includes("next question is coming")), false);
  panels[0].fromWebview({ type: "submit", selectedIndex: 1 });
  await waitUntil(() => panels[0].feedback().some(item => (item as { passed?: boolean }).passed === true));
  panels[0].fromWebview({ type: "next_question" });
  assert.equal(await session, true);
  await f.sync();
  const [row] = f.backend.database.history();
  assert.equal(row.outcome, "pass");
  assert.equal(row.score, 0.5);
  assert.equal(row.source, "recall");
});

test("a three-option multiple-choice miss is a fail with score 0", async t => {
  const question = { ...MCQ_QUESTION, options: ["5", "6", "123"] } as GeneratedQuestion;
  const f = await captureFixture(t, question);
  const gate = runComprehensionGate(original, f.context as never, "javascript", { source: "agent", filePath: "/project/app.ts" });
  await waitUntil(() => panels.length === 1); panels[0].fromWebview({ type: "ready" });
  await waitUntil(() => panels[0].questions().length === 1);
  panels[0].fromWebview({ type: "submit", selectedIndex: 0 });
  await waitUntil(() => panels[0].feedback().some(item => (item as { allowRetry?: boolean }).allowRetry === false));
  panels[0].fromWebview({ type: "next_question" });
  assert.equal(await gate, false);
  await f.sync();
  const [row] = f.backend.database.history();
  assert.equal(row.outcome, "fail");
  assert.equal(row.score, 0);
});

test("batch keep uses 50, 70, and 100 percent by strictness, and 50 when unset", () => {
  assert.equal(batchKeepThreshold(undefined, true), 0.5);
  assert.equal(batchKeepThreshold("lenient", true), 0.5);
  assert.equal(batchKeepThreshold("standard", true), 0.7);
  assert.equal(batchKeepThreshold("strict", true), 1);
  assert.equal(batchKeepThreshold("standard", false), 0.5);
  assert.equal(batchMeetsThreshold(5, 9, undefined, true), true);
  assert.equal(batchMeetsThreshold(4, 9, undefined, true), false);
  assert.equal(batchMeetsThreshold(7, 9, "standard", true), true);
  assert.equal(batchMeetsThreshold(6, 9, "standard", true), false);
  assert.equal(batchMeetsThreshold(8, 9, "strict", true), false);
  assert.equal(batchMeetsThreshold(9, 9, "strict", true), true);
});

test("map filters by project and hides leftover sample files", async t => {
  const f = await fixture(t);
  const now = Date.UTC(2026, 2, 1);
  const file = (path: string, project: { id: string; name: string }, installationId = "test-install") => ({
    schemaVersion: 1 as const, type: "file.updated" as const, eventId: "file-" + project.id + "-" + path, installationId,
    occurredAt: now, path, concepts: ["control-flow"], topic: path, passed: true, aiWritten: true, core: true,
    complexity: 1, centrality: 0.5, updatedAt: now, project,
  });
  f.backend.database.insert(file("src/app.ts", { id: "project-a", name: "Alpha" }));
  f.backend.database.insert(file("src/app.ts", { id: "project-b", name: "Beta" }));
  f.backend.database.insert(file("src/server.ts", { id: "sample", name: "Course app" }, "sample-course"));
  const legacy = {
    schemaVersion: 1 as const, type: "file.updated" as const, eventId: "file-legacy", installationId: "test-install",
    occurredAt: now, path: "src/hands.py", concepts: ["control-flow"], topic: "hands", passed: true, aiWritten: true, core: true,
    complexity: 1, centrality: 0.5, updatedAt: now,
  };
  f.backend.database.insert(legacy);
  const review = event("pass", 1);
  review.eventId = "review-hands";
  review.filePath = "src/hands.py";
  review.project = { id: "project-b", name: "Beta" };
  f.backend.database.insert(review);
  const all = f.backend.database.map(now);
  assert.equal(all.files.some(row => row.path === "src/server.ts"), false);
  assert.equal(all.files.filter(row => row.path === "src/app.ts").length, 2);
  const beta = f.backend.database.map(now, "project-b");
  assert.deepEqual(beta.files.map(row => row.path).sort(), ["src/app.ts", "src/hands.py"]);
  assert.equal(beta.files.every(row => row.projectId === "project-b"), true);
  const alpha = await (await f.request("/v1/map?projectId=project-a")).json() as { files: { path: string; projectId: string }[]; projectId: string };
  assert.equal(alpha.projectId, "project-a");
  assert.deepEqual(alpha.files.map(row => row.path), ["src/app.ts"]);
});

test("each chunk keeps a distinct recall topic", () => {
  const chunk = (unit: string, signature: string): CodeChunk => ({
    filePath: "src/app.ts",
    unit,
    code: "function " + unit + "() {}",
    startLine: 1,
    endLine: 2,
    fact: { signature } as CodeChunk["fact"],
  });
  assert.notEqual(topicOf(chunk("add", "add(a, b)")), topicOf(chunk("total", "total(xs)")));
});

test("recall links carry the card and older topic links still parse", () => {
  assert.equal(parseRecallTopic("  binary search "), "binary search");
  assert.equal(parseRecallTopic(""), null);
  assert.equal(parseRecallTopic("a\nb"), null);
  const cardId = "a".repeat(32);
  assert.equal(recallUri(cardId, "cursor"), "cursor://comprehension-guard.comprehension-guard/recall?card=" + cardId);
  assert.throws(() => recallUri("trees", "cursor"));
  assert.equal(parseRecallCardId(cardId + "&x=1"), null);
  assert.equal(parseEditorScheme("vscode"), "vscode");
  assert.equal(parseEditorScheme("file"), null);
});
