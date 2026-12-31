import * as fs from "node:fs";
import * as http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { isDashboardEvent } from "../../src/dashboard/protocol";
import { demoEvents, isDemoScenario } from "../../src/dashboard/demoScenarios";
import { DashboardDatabase, withDemoView } from "./database";
import { interviewAnswer, interviewList, interviewPrep, interviewRead, interviewStart } from "./interview";
import { searchProject } from "../../src/memory/codeIndex";
import { isProjectId } from "../../src/dashboard/views";
import { hasFeature, licenseActivate, licenseCheckout, licensePortal, licenseRefresh, licenseSignin, licenseStatus, subscriptionRequired } from "./license";
import { hooksInstalled, installHooks, probeCli, probeOllama } from "./setupActions";
import { isSetupRecord, keyPresence, readProviderKeys, readSetup, setupAsSettings, writeProviderKey, writeSetup, type SetupRecord } from "./setupStore";
import * as path from "node:path";

async function readJson(req: http.IncomingMessage, reply: (status: number, value: unknown) => void): Promise<unknown | undefined> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") { reply(415, { error: "JSON required" }); return; }
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 128 * 1024) { reply(413, { error: "Event too large" }); req.resume(); return; }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { reply(400, { error: "Invalid JSON" }); return; }
}

function isPaidPath(pathname: string): boolean {
  return pathname === "/v1/prepsets"
    || pathname === "/v1/code/search"
    || pathname === "/v1/interview/brief"
    || pathname === "/v1/interview/prep"
    || pathname === "/v1/interviews"
    || pathname.startsWith("/v1/interviews/");
}

export async function startDashboardBackend(options: { databasePath: string; token: string; port?: number; demoScenarios?: boolean }) {
  if (!/^[a-f0-9]{64}$/.test(options.token)) throw new Error("A 32-byte hex pairing token is required");
  const database = new DashboardDatabase(options.databasePath);
  const keyDir = path.dirname(options.databasePath);
  let lastSeenAt: number | null = null;
  const server = http.createServer((req, res) => {
    const demoView = options.demoScenarios === true && req.headers["x-drawbridge-demo"] === "1";
    withDemoView(demoView, () => { void respond(req, res, demoView); });
  });
  async function respond(req: http.IncomingMessage, res: http.ServerResponse, demoView: boolean) {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(JSON.stringify(value));
    };
    const auth = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from("Bearer " + options.token);
    // Browser pages are not clients. No CORS support or remote hostnames.
    if (req.headers.origin || !/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? "")) { reply(403, { error: "Local application clients only" }); return; }
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) { reply(401, { error: "Pairing required" }); return; }
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.startsWith("/v1/license")) req.socket?.setTimeout(20000);
      if (req.method === "GET" && url.pathname === "/v1/license") { reply(200, licenseStatus(keyDir)); return; }
      if (req.method === "POST" && url.pathname === "/v1/license/signin") {
        const payload = await readJson(req, reply); if (payload === undefined) return;
        const result = await licenseSignin(payload); reply(result.status, result.body); return;
      }
      if (req.method === "POST" && url.pathname === "/v1/license/activate") {
        const payload = await readJson(req, reply); if (payload === undefined) return;
        const result = await licenseActivate(keyDir, payload); reply(result.status, result.body); return;
      }
      if (req.method === "POST" && url.pathname === "/v1/license/refresh") {
        const payload = await readJson(req, reply); if (payload === undefined) return;
        const result = await licenseRefresh(keyDir); reply(result.status, result.body); return;
      }
      if (req.method === "POST" && url.pathname === "/v1/license/checkout") {
        const payload = await readJson(req, reply); if (payload === undefined) return;
        const result = await licenseCheckout(payload); reply(result.status, result.body); return;
      }
      if (req.method === "POST" && url.pathname === "/v1/license/portal") {
        const payload = await readJson(req, reply); if (payload === undefined) return;
        const result = await licensePortal(keyDir, payload); reply(result.status, result.body); return;
      }
      if (isPaidPath(url.pathname) && !hasFeature(keyDir, "interview")) { reply(402, subscriptionRequired()); return; }
      if (req.method === "GET" && url.pathname === "/v1/status") {
        reply(200, { schemaVersion: 1, extensionConnected: lastSeenAt !== null && Date.now() - lastSeenAt < 45000,
          lastSeenAt, lastSyncedAt: database.lastReceivedAt, revision: database.revision }); return;
      }
      if (req.method === "GET" && url.pathname === "/v1/commits") {
        const projectId = url.searchParams.get("projectId");
        if (projectId !== null && !isProjectId(projectId)) { reply(400, { error: "Invalid project ID" }); return; }
        reply(200, { commits: database.commits(projectId ?? undefined), projectId }); return;
      }
      if (req.method === "GET" && url.pathname === "/v1/history") {
        const limit = Number(url.searchParams.get("limit") ?? 50), offset = Number(url.searchParams.get("offset") ?? 0);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) { reply(400, { error: "Invalid pagination" }); return; }
        const projectId = url.searchParams.get("projectId");
        if (projectId !== null && !isProjectId(projectId)) { reply(400, { error: "Invalid project ID" }); return; }
        reply(200, { checks: database.history(limit, offset, projectId ?? undefined), limit, offset, projectId }); return;
      }
      if (req.method === "GET" && url.pathname === "/v1/projects") { reply(200, { projects: database.projects() }); return; }
      if (req.method === "GET" && url.pathname === "/v1/home") { reply(200, database.home()); return; }
      if (req.method === "GET" && url.pathname === "/v1/growth") {
        const days = url.searchParams.get("days") ?? "all";
        if (!["7", "30", "all"].includes(days)) { reply(400, { error: "days must be 7, 30, or all" }); return; }
        reply(200, database.growth(days === "all" ? null : Number(days) as 7 | 30)); return;
      }
      if (req.method === "GET" && url.pathname === "/v1/mastery") { reply(200, { concepts: database.mastery() }); return; }
      if (req.method === "GET" && url.pathname === "/v1/recall") {
        const due = url.searchParams.get("due");
        reply(200, { cards: database.recall(due === "now" ? Date.now() : undefined) }); return;
      }
      if (req.method === "GET" && url.pathname === "/v1/files") { reply(200, { files: database.files() }); return; }
      if (req.method === "GET" && url.pathname === "/v1/files/edges") { reply(200, { edges: database.edges() }); return; }
      if (req.method === "GET" && url.pathname === "/v1/profile") { reply(200, { profile: database.profile() }); return; }
      if (req.method === "GET" && url.pathname === "/v1/prepsets") { reply(200, { sets: database.prepSets() }); return; }
      if (req.method === "GET" && url.pathname === "/v1/checks") { reply(200, { checks: database.checks() }); return; }
      if (req.method === "GET" && url.pathname === "/v1/settings") {
        const stored = database.settings();
        const setup = readSetup(keyDir);
        reply(200, { settings: stored ?? (setup ? setupAsSettings(setup) : null) });
        return;
      }
      if (url.pathname.startsWith("/v1/setup")) req.socket.setTimeout(20000);
      if (req.method === "GET" && url.pathname === "/v1/setup") {
        reply(200, {
          setup: readSetup(keyDir),
          keys: keyPresence(keyDir),
          hooksInstalled: hooksInstalled(),
          extensionConnected: lastSeenAt !== null && Date.now() - lastSeenAt < 45000,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/setup/secrets") {
        reply(200, { keys: readProviderKeys(keyDir) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/setup") {
        const payload = await readJson(req, reply); if (payload === undefined) return;
        if (!isSetupRecord(payload)) { reply(400, { error: "Invalid setup" }); return; }
        const record = { ...(payload as SetupRecord), updatedAt: Date.now() };
        writeSetup(keyDir, record);
        let hooks = { ok: true, detail: "" };
        if (record.installHooks) hooks = installHooks();
        reply(200, { setup: record, hooksInstalled: hooksInstalled(), hookDetail: hooks.detail });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/setup/key") {
        const payload = await readJson(req, reply); if (payload === undefined) return;
        const body = payload as { provider?: unknown; key?: unknown };
        if (typeof body.provider !== "string" || typeof body.key !== "string") { reply(400, { error: "Invalid key" }); return; }
        try { writeProviderKey(keyDir, body.provider, body.key); }
        catch { reply(400, { error: "Invalid key" }); return; }
        reply(200, { keys: keyPresence(keyDir) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/setup/cli") {
        const payload = await readJson(req, reply); if (payload === undefined) return;
        const provider = (payload as { provider?: unknown }).provider;
        if (typeof provider !== "string") { reply(400, { error: "Invalid provider" }); return; }
        reply(200, probeCli(provider));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/setup/ollama") {
        reply(200, await probeOllama());
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/setup/hooks") {
        const result = installHooks();
        reply(result.ok ? 200 : 500, { hooksInstalled: hooksInstalled(), detail: result.detail });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/rank") { reply(200, database.rank()); return; }
      if (demoView && req.method === "GET" && url.pathname === "/v1/demo/scenario") {
        reply(200, { scenario: database.activeScenario() }); return;
      }
      if (demoView && req.method === "POST" && url.pathname === "/v1/demo/scenario") {
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") { reply(415, { error: "JSON required" }); return; }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        let body: unknown;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { reply(400, { error: "Invalid JSON" }); return; }
        const name = body && typeof body === "object" && "name" in body ? (body as { name: unknown }).name : null;
        if (name === null) { database.clearActive(); reply(200, { scenario: null }); return; }
        if (!isDemoScenario(name)) { reply(400, { error: "Unknown scenario" }); return; }
        reply(200, { scenario: database.loadDemo(name, demoEvents(name)) }); return;
      }
      if (req.method === "GET" && url.pathname === "/v1/map") {
        const projectId = url.searchParams.get("projectId");
        if (projectId !== null && !isProjectId(projectId)) { reply(400, { error: "Invalid project ID" }); return; }
        reply(200, database.map(Date.now(), projectId ?? undefined)); return;
      }
      if (req.method === "GET" && url.pathname === "/v1/interview/brief") {
        try { reply(200, JSON.parse(fs.readFileSync(path.join(keyDir, "prep-brief.json"), "utf8"))); }
        catch { reply(200, { company: "", role: "", focus: "", projectId: "", projectName: "" }); }
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/code/search") {
        const projectId = url.searchParams.get("projectId") ?? "";
        const q = url.searchParams.get("q") ?? "";
        if (!isProjectId(projectId) || q.length > 500) { reply(400, { error: "Invalid search" }); return; }
        reply(200, { hits: searchProject(keyDir, projectId, q, 4) }); return;
      }
      if (url.pathname.startsWith("/v1/interview")) req.socket?.setTimeout(120000);
      if (req.method === "GET" && url.pathname === "/v1/interview/prep") {
        const projectId = url.searchParams.get("projectId") ?? "";
        if (!isProjectId(projectId)) { reply(400, { error: "Invalid project ID" }); return; }
        const result = interviewPrep(database, projectId); reply(result.status, result.body); return;
      }
      if (req.method === "GET" && url.pathname === "/v1/interviews") { reply(200, interviewList(database)); return; }
      const interviewMatch = url.pathname.match(/^\/v1\/interviews\/([0-9a-f-]{36})(\/answer)?$/);
      if (interviewMatch && req.method === "GET" && !interviewMatch[2]) {
        const result = interviewRead(database, interviewMatch[1]); reply(result.status, result.body); return;
      }
      if (interviewMatch && req.method === "POST") {
        const payload = await readJson(req, reply);
        if (payload === undefined) return;
        const result = interviewMatch[2]
          ? await interviewAnswer(database, keyDir, interviewMatch[1], payload)
          : { status: 404, body: { error: "Not found" } };
        reply(result.status, result.body); return;
      }
      if (req.method === "POST" && url.pathname === "/v1/interviews") {
        const payload = await readJson(req, reply);
        if (payload === undefined) return;
        const result = await interviewStart(database, keyDir, payload);
        reply(result.status, result.body); return;
      }
      if (req.method !== "POST" || !["/v1/events", "/v1/heartbeat"].includes(url.pathname)) { reply(404, { error: "Not found" }); return; }
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") { reply(415, { error: "JSON required" }); return; }
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 128 * 1024) { reply(413, { error: "Event too large" }); req.resume(); return; }
        chunks.push(chunk);
      }
      let event: unknown;
      try { event = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { reply(400, { error: "Invalid JSON" }); return; }
      if (url.pathname === "/v1/heartbeat") { lastSeenAt = Date.now(); reply(200, { ok: true }); return; }
      if (!isDashboardEvent(event)) { reply(400, { error: "Invalid dashboard v1 event" }); return; }
      try { database.insert(event); }
      catch (e) { if ((e as Error).message.includes("Event ID")) { reply(409, { error: "Event ID conflict" }); return; } throw e; }
      lastSeenAt = Date.now();
      reply(200, { eventId: event.eventId }); // Acknowledge only after SQLite commits.
    } catch { if (!res.headersSent) reply(500, { error: "Could not store request" }); }
  }
  server.requestTimeout = 20000;
  server.headersTimeout = 5000;
  server.setTimeout(5000, socket => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 43821, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
  } catch (e) { database.close(); throw e; }
  const port = (server.address() as import("node:net").AddressInfo).port;
  return { endpoint: "http://127.0.0.1:" + port, database,
    close: () => new Promise<void>((resolve) => {
      try { database.close(); } catch { /* Already closed. */ }
      server.close(() => resolve());
      server.closeAllConnections();
    }) };
}
