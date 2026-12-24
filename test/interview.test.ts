import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { generateKeyPairSync } from "node:crypto";
import { startDashboardBackend } from "../desktop/backend/server";
import { signEntitlement } from "../src/license/jwt";
import { gradeFromMap, missingProbe, needsFollowUp } from "../desktop/backend/interview";
import { embed } from "../src/memory/vectors";
import { searchChunks, searchProject, sharedRagPath, writeSharedRag, readSharedRag, type StoredChunk } from "../src/memory/codeIndex";
import type { DashboardEvent, FileEvent, MasteryEvent, RecallEvent, ReviewEvent } from "../src/dashboard/protocol";

const token = "b".repeat(64);
const licenseKeys = generateKeyPairSync("ed25519");
const licensePublic = licenseKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
const licensePrivate = licenseKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
process.env.DRAWBRIDGE_LICENSE_PUBLIC_KEY = licensePublic;

function writeLicense(directory: string, kind: "pro" | "grace" | "stale" | "tampered") {
  const now = Math.floor(Date.now() / 1000);
  const exp = kind === "pro" ? now + 3600 : kind === "grace" ? now - 60 : now - 8 * 86400;
  let signed = signEntitlement(licensePrivate, { sub: "pro@example.com", features: ["interview", "strictness"], exp, iat: now, typ: "entitlement" });
  if (kind === "tampered") signed = signed.slice(0, 12) + (signed[12] === "a" ? "b" : "a") + signed.slice(13);
  return fs.writeFile(path.join(directory, "license.json"), JSON.stringify({ token: signed, email: "pro@example.com" }));
}
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
const projectId = "course-app";

function envelope(type: DashboardEvent["type"]): Pick<DashboardEvent, "schemaVersion" | "eventId" | "installationId" | "occurredAt"> & { type: DashboardEvent["type"] } {
  return { schemaVersion: 1, type, eventId: randomUUID(), installationId: "test-install", occurredAt: Date.now() };
}

function review(topic: string, concept: string, filePath: string, score = 0.4): ReviewEvent {
  return {
    ...envelope("review.recorded"), type: "review.recorded",
    project: { id: projectId, name: "Course app" }, concepts: [concept], topic,
    question: "What does " + topic + " do?", answer: "It handles " + concept + ".",
    feedback: "The empty case is missing.", misconception: "Ignores an empty list.",
    outcome: "fail", score, source: "agent", mode: "free-text", shape: "chunk",
    groupId: randomUUID(), filePath, retries: 0, masteryAfter: score,
  };
}

function mastery(concept: string, value: number): MasteryEvent {
  return { ...envelope("mastery.updated"), type: "mastery.updated", concept, mastery: value, elo: 1000, attempts: 3, lastSeen: Date.now() };
}

function file(filePath: string, concept: string, topic: string): FileEvent {
  return {
    ...envelope("file.updated"), type: "file.updated", path: filePath, concepts: [concept], topic,
    passed: true, aiWritten: true, core: true, complexity: 2, centrality: 0.4, updatedAt: Date.now(),
  };
}

function card(concept: string, topic: string, dueAt: number): RecallEvent {
  return {
    ...envelope("recall.updated"), type: "recall.updated", concept, topic, cardId: createHash("sha256").update(topic).digest("hex").slice(0, 32), ease: 2.4, intervalDays: 1,
    repetitions: 2, dueAt, stability: 4, difficulty: 5, lastReview: Date.now() - 86400000,
  };
}

async function fixture(t: import("node:test").TestContext, license: "pro" | "none" | "grace" | "stale" | "tampered" = "pro") {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-interview-"));
  if (license !== "none") await writeLicense(directory, license);
  const backend = await startDashboardBackend({ databasePath: path.join(directory, "dashboard.sqlite"), token, port: 0 });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await backend.close(); } };
  t.after(async () => {
    await close();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const request = (route: string, body?: unknown, override: Record<string, string> = {}) => fetch(backend.endpoint + route, {
    method: body === undefined ? "GET" : "POST", headers: { ...headers, ...override },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { directory, backend, request };
}

async function seed(request: (route: string, body?: unknown) => Promise<Response>) {
  const now = Date.now();
  const events: DashboardEvent[] = [
    review("average()", "complexity", "src/util/math.ts", 0.3),
    review("recordGrade()", "complexity", "src/services/grades.ts", 0.35),
    review("mountCourses()", "control-flow", "src/routes/courses.ts", 0.9),
    review("query()", "io", "src/db/client.ts", 0.85),
    mastery("complexity", 0.2),
    mastery("control-flow", 0.9),
    mastery("io", 0.88),
    file("src/util/math.ts", "complexity", "average()"),
    file("src/services/grades.ts", "complexity", "recordGrade()"),
    file("src/routes/courses.ts", "control-flow", "mountCourses()"),
    file("src/db/client.ts", "io", "query()"),
    // Recall is stored one card per concept, so the due topic has to be the last write for complexity.
    card("complexity", "recordGrade()", now + 86400000),
    card("complexity", "average()", now - 1000),
    card("control-flow", "mountCourses()", now + 86400000),
    card("io", "query()", now + 86400000),
  ];
  for (const event of events) assert.equal((await request("/v1/events", event)).status, 200);
}

const spoken = "I look at src/util/math.ts because the function checks the empty list instead of throwing, and I would rather validate the input than crash when the project grows to ten thousand users.";

test("follow-ups stop once an answer is specific enough", () => {
  assert.equal(needsFollowUp("too short", 0, 2), true);
  assert.equal(needsFollowUp("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen", 0, 2), true);
  assert.equal(needsFollowUp(spoken, 0, 2), false);
  assert.equal(needsFollowUp("short", 2, 2), false);
  assert.equal(missingProbe("We built the app together.", ["src/util/math.ts"], "grill"), "ownership");
  assert.equal(missingProbe(spoken, ["src/util/math.ts"], "grill"), null);
  assert.equal(missingProbe("I wrote src/util/math.ts and it passed the tests because I measured it.", ["src/util/math.ts"], "behavioral"), "alternative");
});

test("map grading rewards a named file and a tradeoff", () => {
  const named = gradeFromMap("I would change src/util/math.ts because the empty list is the failure path instead of throwing.", "Name the file.", ["src/util/math.ts"]);
  assert.ok(named.score > 0.5);
  assert.match(named.accuracy, /math\.ts/);
  const vague = gradeFromMap("It works.", "Name the file.", ["src/util/math.ts"]);
  assert.ok(vague.score < named.score);
  assert.match(vague.accuracy, /did not name a file/);
});

test("code search ranks the matching chunk and caps the excerpt", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-rag-"));
  const chunks: StoredChunk[] = [
    { path: "src/util/math.ts", name: "average", startLine: 4, text: "function average(values) { return values.reduce((a, b) => a + b, 0) / values.length }", vector: embed("function average values reduce") },
    { path: "src/db/client.ts", name: "query", startLine: 10, text: "function query(sql) { return db.all(sql) }", vector: embed("function query sql database") },
    { path: "src/long.ts", name: "wall", startLine: 1, text: "token ".repeat(400), vector: embed("token") },
  ];
  writeSharedRag(directory, { projectId: "course-app", updatedAt: 1, chunks });
  const hits = searchProject(directory, "course-app", "average values reduce", 2);
  assert.equal(hits[0].name, "average");
  assert.equal(hits[0].path, "src/util/math.ts");
  const capped = searchChunks(chunks, "token", 1);
  assert.ok(capped[0].text.length <= 500);
  assert.deepEqual(searchProject(directory, "missing", "average"), []);
  assert.equal(readSharedRag(directory, "course-app")?.chunks.length, 3);
  await fs.writeFile(sharedRagPath(directory, "course-app"), "{", "utf8");
  assert.equal(readSharedRag(directory, "course-app"), null);
  writeSharedRag(directory, { projectId: "../outside", updatedAt: 1, chunks: [] });
  const escaped = sharedRagPath(directory, "../outside");
  assert.equal(path.basename(escaped), "de.json");
  assert.equal(path.dirname(escaped), path.join(directory, "rag"));
  assert.equal(await fs.access(escaped).then(() => true, () => false), true);
  assert.equal(await fs.access(path.join(directory, "outside.json")).then(() => true, () => false), false);
  await fs.rm(directory, { recursive: true, force: true });
});

test("paid routes follow the signed entitlement, including the offline grace window", async (t) => {
  const open = await fixture(t, "none");
  const denied = await open.request("/v1/interviews", { projectId, minutes: 10 });
  assert.equal(denied.status, 402);
  const body = await denied.json() as { error: string; upgradeUrl: string };
  assert.equal(body.error, "Subscription required");
  assert.equal(typeof body.upgradeUrl, "string");
  assert.equal((await open.request("/v1/code/search?projectId=" + projectId + "&q=average")).status, 402);
  assert.equal((await open.request("/v1/prepsets")).status, 402);
  const status = await (await open.request("/v1/license")).json() as { features: string[] };
  assert.deepEqual(status.features, []);

  const grace = await fixture(t, "grace");
  assert.equal((await grace.request("/v1/interviews", {})).status, 400);
  const stale = await fixture(t, "stale");
  assert.equal((await stale.request("/v1/code/search?projectId=" + projectId + "&q=average")).status, 402);
  const tampered = await fixture(t, "tampered");
  assert.equal((await tampered.request("/v1/interview/brief")).status, 402);
});

test("interview rejects a missing project, a bad session, and an empty or huge answer", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request("/v1/interviews", {})).status, 400);
  assert.equal((await f.request("/v1/interviews", { projectId: "missing", minutes: 10 })).status, 404);
  assert.equal((await f.request("/v1/interviews", { projectId, minutes: 15 })).status, 400);
  assert.equal((await f.request("/v1/interviews", { projectId, minutes: 10 }, { Authorization: "Bearer no" })).status, 401);
  await seed(f.request);
  const started = await (await f.request("/v1/interviews", { projectId, minutes: 10, company: "Stripe", role: "internship", focus: "" })).json() as { interview: { id: string } };
  assert.equal((await f.request("/v1/interviews/" + started.interview.id + "/answer", { answer: "   " })).status, 400);
  assert.equal((await f.request("/v1/interviews/" + started.interview.id + "/answer", { answer: "x".repeat(8001) })).status, 400);
  assert.equal((await f.request("/v1/interviews/" + randomUUID() + "/answer", { answer: spoken })).status, 404);
  assert.equal((await f.request("/v1/code/search?projectId=&q=average")).status, 400);
  assert.equal((await f.request("/v1/code/search?projectId=" + projectId + "&q=" + "x".repeat(501))).status, 400);
});

test("questions name the project file and interleave topics across concepts", async (t) => {
  const f = await fixture(t);
  await seed(f.request);
  writeSharedRag(f.directory, {
    projectId, updatedAt: 1,
    chunks: [{ path: "src/util/math.ts", name: "average", startLine: 4, text: "function average(values) { if (!values.length) return 0 }", vector: embed("average values length") }],
  });
  const started = await (await f.request("/v1/interviews", {
    projectId, minutes: 30, company: "Stripe", role: "internship", focus: "",
  })).json() as { interview: { id: string; company: string; role: string; pending: { title: string; topic: string; question: string; followUp: boolean } } };
  assert.equal(started.interview.company, "Stripe");
  assert.equal(started.interview.role, "internship");
  assert.equal(started.interview.pending.topic, "");
  assert.match(started.interview.pending.question, /Course app/);
  assert.match(started.interview.pending.question, /Stripe/);

  const brief = await (await f.request("/v1/interview/brief")).json() as { company: string; focus: string; projectId: string };
  assert.equal(brief.company, "Stripe");
  assert.equal(brief.projectId, projectId);

  const topics: { topic: string; concept: string; question: string }[] = [];
  let current = started.interview as typeof started.interview & { pending: { title: string; topic: string; concept: string; question: string; followUp: boolean } | null };
  for (let step = 0; step < 8; step++) {
    const response = await f.request("/v1/interviews/" + current.id + "/answer", { answer: spoken });
    assert.equal(response.status, 200);
    current = (await response.json() as { interview: typeof current }).interview;
    if (!current.pending) break;
    if (current.pending.followUp) continue;
    topics.push({ topic: current.pending.topic, concept: current.pending.concept, question: current.pending.question });
  }
  assert.ok(topics.length >= 3);
  assert.equal(topics[0].topic, "average()");
  assert.equal(topics[0].concept, "complexity");
  const specific = topics.find((item) => item.question.includes(item.topic) && /src\/.+\.ts/.test(item.question));
  assert.ok(specific, "a later question should name the topic and its file");
  for (let i = 1; i < topics.length; i++) {
    if (!topics[i].topic || !topics[i - 1].topic) continue;
    assert.notEqual(topics[i].topic, topics[i - 1].topic);
    if (topics[i].concept && topics[i - 1].concept) assert.notEqual(topics[i].concept, topics[i - 1].concept);
  }
  const search = await (await f.request("/v1/code/search?projectId=" + projectId + "&q=average%20values")).json() as { hits: { name: string; text: string }[] };
  assert.equal(search.hits[0].name, "average");
  assert.match(search.hits[0].text, /values\.length/);
});

test("a focus on one topic keeps later questions on that code", async (t) => {
  const f = await fixture(t);
  await seed(f.request);
  const started = await (await f.request("/v1/interviews", {
    projectId, minutes: 20, company: "", role: "", focus: "recordGrade()",
  })).json() as { interview: { id: string; pending: { topic: string; question: string } | null } };
  let current = started.interview;
  const questions: string[] = [];
  for (let step = 0; step < 6 && current.pending; step++) {
    const response = await f.request("/v1/interviews/" + current.id + "/answer", { answer: spoken });
    current = (await response.json() as { interview: typeof current }).interview;
    if (current.pending && !current.pending.question.startsWith("That would not") && !current.pending.question.startsWith("What else")) {
      questions.push(current.pending.question);
    }
  }
  assert.ok(questions.some((question) => question.includes("recordGrade()") && question.includes("src/services/grades.ts")));
});

test("a short answer stays on the same question, and an unknown focus still starts", async (t) => {
  const f = await fixture(t);
  await seed(f.request);
  const started = await (await f.request("/v1/interviews", { projectId, minutes: 10, company: "", role: "", focus: "not-a-recorded-topic" })).json() as { interview: { id: string; pending: { topic: string; question: string; followUp: boolean } | null } };
  assert.match(started.interview.pending?.question ?? "", /Course app/);
  const followed = await (await f.request("/v1/interviews/" + started.interview.id + "/answer", { answer: "It sorts numbers." })).json() as { interview: { pending: { followUp: boolean; topic: string; question: string } | null } };
  assert.equal(followed.interview.pending?.followUp, true);
  assert.equal(followed.interview.pending?.topic, "");
  assert.match(followed.interview.pending?.question ?? "", /personally change/);
  const empty = await (await f.request("/v1/code/search?projectId=" + projectId + "&q=average")).json() as { hits: unknown[] };
  assert.deepEqual(empty.hits, []);
});

test("a team-only answer is probed for ownership, and the miss is asked first next time", async (t) => {
  const f = await fixture(t);
  await seed(f.request);
  const team = "We shipped the app as a team and it worked.";
  const started = await (await f.request("/v1/interviews", { projectId, minutes: 10, company: "", role: "", focus: "", kind: "grill" })).json() as { interview: { id: string; pending: { followUp: boolean; question: string } | null; status: string } };
  let current = started.interview;
  const firstFollow = await (await f.request("/v1/interviews/" + current.id + "/answer", { answer: team })).json() as { interview: typeof current };
  assert.equal(firstFollow.interview.pending?.followUp, true);
  assert.match(firstFollow.interview.pending?.question ?? "", /personally change/);
  current = firstFollow.interview;
  for (let step = 0; step < 8 && current.pending; step++) {
    current = (await (await f.request("/v1/interviews/" + current.id + "/answer", { answer: team })).json() as { interview: typeof current }).interview;
  }
  assert.equal(current.status, "complete");
  const saved = JSON.parse(await fs.readFile(path.join(f.directory, "interview-misses.json"), "utf8")) as { probe: string; projectId: string }[];
  assert.equal(saved[0].probe, "ownership");
  assert.equal(saved[0].projectId, projectId);
  const again = await (await f.request("/v1/interviews", { projectId, minutes: 10, company: "", role: "", focus: "" })).json() as { interview: { pending: { question: string } | null } };
  assert.match(again.interview.pending?.question ?? "", /personally change/);
  const brief = await (await f.request("/v1/interview/brief")).json() as { probes: string[]; missedProbe: { probe: string } | null };
  assert.ok(brief.probes.includes("ownership"));
  assert.equal(brief.missedProbe?.probe, "ownership");
});

test("design stays on recorded files and behavioral stays on one story", async (t) => {
  const f = await fixture(t);
  await seed(f.request);
  const design = await (await f.request("/v1/interviews", { projectId, minutes: 20, company: "", role: "", focus: "", kind: "design" })).json() as { interview: { id: string; pending: { question: string; followUp: boolean } | null } };
  const designQuestions: string[] = [];
  let current = design.interview;
  for (let step = 0; step < 6 && current.pending; step++) {
    if (!current.pending.followUp) designQuestions.push(current.pending.question);
    current = (await (await f.request("/v1/interviews/" + current.id + "/answer", { answer: spoken })).json() as { interview: typeof current }).interview;
  }
  assert.ok(designQuestions.some((question) => /breaks first/.test(question) && /src\/.+\.ts/.test(question)));
  assert.ok(designQuestions.every((question) => !/kafka/i.test(question)));

  const story = await (await f.request("/v1/interviews", { projectId, minutes: 20, company: "", role: "", focus: "", kind: "behavioral" })).json() as { interview: { id: string; pending: { question: string; followUp: boolean } | null } };
  const storyQuestions: string[] = [];
  current = story.interview;
  for (let step = 0; step < 4 && current.pending; step++) {
    if (!current.pending.followUp) storyQuestions.push(current.pending.question);
    current = (await (await f.request("/v1/interviews/" + current.id + "/answer", { answer: spoken })).json() as { interview: typeof current }).interview;
  }
  assert.ok(storyQuestions.some((question) => /personally do|consider and reject|know that choice worked/.test(question)));
  assert.ok(storyQuestions.every((question) => !question.includes("average()")));
});

test("a finished interview rejects another answer", async (t) => {
  const f = await fixture(t);
  await seed(f.request);
  const started = await (await f.request("/v1/interviews", { projectId, minutes: 10, company: "", role: "", focus: "" })).json() as { interview: { id: string; pending: unknown; status: string } };
  let current = started.interview;
  for (let step = 0; step < 8 && current.pending; step++) {
    current = (await (await f.request("/v1/interviews/" + current.id + "/answer", { answer: spoken })).json() as { interview: typeof current }).interview;
  }
  assert.equal(current.status, "complete");
  assert.equal((await f.request("/v1/interviews/" + current.id + "/answer", { answer: spoken })).status, 409);
});

test("the MCP server lists its tools and reads the saved brief", async (t) => {
  const f = await fixture(t);
  await seed(f.request);
  await f.request("/v1/interviews", { projectId, minutes: 10, company: "Stripe", role: "internship", focus: "average()" });
  await fs.writeFile(path.join(f.directory, "pairing-token"), token, "utf8");
  const port = new URL(f.backend.endpoint).port;
  const child = spawn(process.execPath, [path.resolve("scripts/drawbridge-mcp.mjs")], {
    env: { ...process.env, DRAWBRIDGE_DATA_DIR: f.directory, DRAWBRIDGE_PORT: port },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  const frames: { id?: number; result?: { tools?: { name: string }[]; content?: { text: string }[] } }[] = [];
  let buffer = Buffer.alloc(0);
  child.stdout.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const match = /Content-Length:\s*(\d+)/i.exec(buffer.slice(0, headerEnd).toString("utf8"));
      if (!match) { buffer = buffer.slice(headerEnd + 4); continue; }
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (buffer.length < start + length) return;
      frames.push(JSON.parse(buffer.slice(start, start + length).toString("utf8")));
      buffer = buffer.slice(start + length);
    }
  });
  const send = (message: unknown) => {
    const json = JSON.stringify(message);
    child.stdin.write("Content-Length: " + Buffer.byteLength(json) + "\r\n\r\n" + json);
  };
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "prep_brief", arguments: {} } });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "missing", arguments: {} } });
  const ready = async () => {
    const started = Date.now();
    while (frames.length < 4 && Date.now() - started < 5000) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await ready();
  const byId = (id: number) => frames.find((frame) => frame.id === id);
  assert.ok(byId(1)?.result);
  assert.ok(byId(2)?.result?.tools?.some((tool) => tool.name === "search_code"));
  const brief = JSON.parse(byId(3)?.result?.content?.[0].text ?? "{}") as { company: string; focus: string };
  assert.equal(brief.company, "Stripe");
  assert.equal(brief.focus, "average()");
  const missing = JSON.parse(byId(4)?.result?.content?.[0].text ?? "{}") as { error: string };
  assert.match(missing.error, /Unknown tool/);
});
