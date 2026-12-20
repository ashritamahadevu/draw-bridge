import "./network/installVscodeStub";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import * as vscodeStub from "./network/vscodeStub";
import { fakeContext } from "./network/harness";
import { DEFAULT_MISGRADE_REPORT_URL, saveMisgradeReport } from "../src/store";

const require = createRequire(__filename);
const handler = require("../website/api/misgrade.js") as (
  req: { method?: string; body?: unknown },
  res: FakeResponse,
) => Promise<void>;

type FakeResponse = {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
  setHeader(name: string, value: string): void;
  status(code: number): FakeResponse;
  json(value: unknown): FakeResponse;
};

function fakeResponse(): FakeResponse {
  const res: FakeResponse = {
    statusCode: 200,
    body: undefined,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
  };
  return res;
}

const sampleReport = {
  timestamp: 1_700_000_000_000,
  language: "python",
  question: "What does read return?",
  studentAnswer: "the flipped frame",
  feedback: "missing the mirror check",
  snippetPreview: "return cv2.flip(frame, 1) if self.mirror else frame",
  conceptTags: ["opencv"],
  judgeConfigId: "judge-1",
};

test("misgrade API stores a valid report and rejects a bad one", async (t) => {
  const previousUrl = process.env.KV_REST_API_URL;
  const previousToken = process.env.KV_REST_API_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.KV_REST_API_URL = "https://redis.example";
  process.env.KV_REST_API_TOKEN = "token";
  const calls: unknown[] = [];
  globalThis.fetch = (async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify([{ result: 1 }, { result: "OK" }]), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.KV_REST_API_URL;
    else process.env.KV_REST_API_URL = previousUrl;
    if (previousToken === undefined) delete process.env.KV_REST_API_TOKEN;
    else process.env.KV_REST_API_TOKEN = previousToken;
  });

  const bad = fakeResponse();
  await handler({ method: "POST", body: { timestamp: 1 } }, bad);
  assert.equal(bad.statusCode, 400);
  assert.equal(calls.length, 0);

  const ok = fakeResponse();
  await handler({ method: "POST", body: sampleReport }, ok);
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.body, { ok: true });
  assert.equal(calls.length, 1);
  const commands = calls[0] as [string, string, string][];
  assert.equal(commands[0][0], "LPUSH");
  assert.equal(commands[0][1], "misgrade:reports");
  const stored = JSON.parse(commands[0][2]) as typeof sampleReport & { receivedAt: string };
  assert.equal(stored.question, sampleReport.question);
  assert.equal(stored.studentAnswer, sampleReport.studentAnswer);
  assert.equal(commands[1][0], "LTRIM");
});

test("dispute posts to the default DrawBridge URL when the setting is unset", async (t) => {
  vscodeStub.settings.delete("comprehensionGuard.misgradeReportUrl");
  const previousFetch = globalThis.fetch;
  const posts: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (input, init) => {
    posts.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const ctx = fakeContext();
  const result = await saveMisgradeReport(ctx as never, sampleReport);
  assert.equal(result.sent, true);
  assert.equal((ctx.store.get("comprehensionGuard.misgradeReports") as unknown[]).length, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, DEFAULT_MISGRADE_REPORT_URL);
  assert.deepEqual(posts[0].body, sampleReport);
});
