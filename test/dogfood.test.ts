import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { dogfoodSkillPaths, planHookInstall } from "../src/agentProtocol";
import {
  ghIssueArgs,
  issueBody,
  issueTitle,
  needsBrowserIssue,
  readDogfoodSettings,
  recordDogfoodCheck,
  shouldRetryWithoutLabel,
  workspaceRelativePath,
  type DogfoodSnapshot,
} from "../src/dogfood";

const SECRET = "sk-test-secret";
const SNIPPET = "function secretSnippet() { return 1 }";
const QUESTION = "What does secretSnippet do?";

const snapshot: DogfoodSnapshot = {
  extensionVersion: "0.0.1",
  editor: "Cursor",
  editorVersion: "1.0.0",
  os: "win32",
  settings: readDogfoodSettings({
    get(key, fallback) {
      const known: Record<string, unknown> = {
        enabled: true,
        charThreshold: 200,
        minAnswerLength: 15,
        provider: "openai",
        model: "gpt",
        gradingMode: "free-text",
        nonCriticalPassFraction: 0.5,
        mode: "auto",
        walkthroughFileThreshold: 7,
        walkthroughLineThreshold: 500,
        maxFollowups: 3,
        agentPause: true,
        checkPreset: "standard",
      };
      if (Object.prototype.hasOwnProperty.call(known, key)) {
        return known[key] as typeof fallback;
      }
      return SECRET as typeof fallback;
    },
  }),
};

test("dogfood settings ignore secret configuration keys", () => {
  const encoded = JSON.stringify(snapshot.settings);
  assert.equal(encoded.includes(SECRET), false);
  assert.equal(snapshot.settings.model, "gpt");
  assert.equal(snapshot.settings.agentPause, true);
  assert.equal(Object.keys(snapshot.settings).includes("supabaseAnonKey"), false);
});

test("dogfood packet keeps a relative path and drops source, secrets, and absolute paths", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dogfood-root-"));
  const outside = path.join(os.tmpdir(), "other-project", "secret.ts");
  const inside = path.join(root, "src", "app.ts");
  assert.equal(workspaceRelativePath(inside, [root]), "src/app.ts");
  assert.equal(workspaceRelativePath(outside, [root]), undefined);
  assert.equal(workspaceRelativePath("src/app.ts", [root]), "src/app.ts");
  assert.equal(workspaceRelativePath(".." + path.sep + "secret.ts", [root]), undefined);

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dogfood-file-")), "dogfood.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    apiKey: SECRET,
    settings: { model: "gpt", supabaseAnonKey: SECRET, misgradeReportUrl: "https://example.test/" + SECRET },
    events: [{
      timestamp: 1,
      source: "agent",
      outcome: "pass",
      language: "ts",
      conceptTags: ["loops"],
      filePath: outside,
      snippet: SNIPPET,
      question: QUESTION,
      studentAnswer: "it returns one",
    }],
  }));

  const packet = recordDogfoodCheck(file, snapshot, {
    timestamp: 2,
    source: "paste",
    outcome: "fail",
    language: "ts",
    conceptTags: ["control-flow"],
    filePath: workspaceRelativePath(inside, [root]),
  });
  const saved = fs.readFileSync(file, "utf8");
  assert.equal(saved.includes(SECRET), false);
  assert.equal(saved.includes(SNIPPET), false);
  assert.equal(saved.includes(QUESTION), false);
  assert.equal(saved.includes("studentAnswer"), false);
  assert.equal(saved.includes(outside.replace(/\\/g, "/")), false);
  assert.equal(saved.includes(outside), false);
  assert.equal(packet.events.length, 2);
  assert.equal(packet.events[0].filePath, undefined);
  assert.equal(packet.events[1].filePath, "src/app.ts");
  assert.equal(issueBody(packet, "The quiz never opened.").includes(SECRET), false);
  assert.equal(issueBody(packet, "The quiz never opened.").includes(SNIPPET), false);
});

test("dogfood report keeps the last five checks and an absolute path never lands in the file", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dogfood-five-")), "dogfood.json");
  let packet = snapshot as unknown as ReturnType<typeof recordDogfoodCheck>;
  for (let i = 0; i < 6; i++) {
    packet = recordDogfoodCheck(file, snapshot, {
      timestamp: i,
      source: "inline",
      outcome: "pass",
      language: "ts",
      conceptTags: [],
      filePath: "C:\\Users\\secret\\project\\src\\file" + i + ".ts",
    });
  }
  assert.equal(packet.events.length, 5);
  assert.equal(packet.events[0].timestamp, 1);
  assert.equal(packet.events.every((event) => event.filePath === undefined), true);
  assert.equal(fs.readFileSync(file, "utf8").includes("Users"), false);
});

test("gh arguments include the dogfood label until a missing-label error", () => {
  assert.deepEqual(ghIssueArgs({ title: "Dogfood: quiz stuck", label: true }), [
    "issue", "create", "--repo", "ashritamahadevu/convergent-collector-app",
    "--title", "Dogfood: quiz stuck", "--body-file", "-", "--label", "dogfood",
  ]);
  assert.equal(ghIssueArgs({ title: "Dogfood: quiz stuck", label: false }).includes("--label"), false);
  assert.equal(issueTitle("The editor\nstuck"), "Dogfood: The editor stuck");
  assert.equal(shouldRetryWithoutLabel("could not add label: 'dogfood' not found"), true);
  assert.equal(shouldRetryWithoutLabel("HTTP 500"), false);
  assert.equal(needsBrowserIssue("please run gh auth login", false), true);
  assert.equal(needsBrowserIssue("", true), true);
  assert.equal(needsBrowserIssue("could not add label: 'dogfood' not found", false), false);
});

test("hook install writes the dogfood skill without changing hook config", () => {
  const home = path.join("/tmp", "guard-home-skill");
  const nodePath = "/usr/local/bin/node";
  const script = "// notifier\n";
  const skill = fs.readFileSync(path.join("hook", "drawbridge-dogfood", "SKILL.md"), "utf8");
  assert.match(skill, /ashritamahadevu\/convergent-collector-app/);
  assert.match(skill, /Do not put project source/);
  const cursor = () => ({
    kind: "ok" as const,
    value: { version: 1, hooks: { sessionStart: [{ command: "echo start" }] } },
  });
  const base = {
    homeDir: home,
    nodePath,
    scriptSource: script,
    claude: { kind: "missing" as const },
    codex: { kind: "missing" as const },
  };
  const without = planHookInstall({ ...base, cursor: cursor() });
  const withSkill = planHookInstall({ ...base, cursor: cursor(), skillSource: skill });
  const hookWrites = (writes: { path: string; contents: string }[]) =>
    writes.filter((write) => path.basename(write.path) !== "SKILL.md");
  assert.deepEqual(hookWrites(withSkill.writes), hookWrites(without.writes));
  assert.deepEqual(withSkill.installed, without.installed);
  assert.deepEqual(
    withSkill.writes.filter((write) => path.basename(write.path) === "SKILL.md").map((write) => write.path).sort(),
    dogfoodSkillPaths(home).sort(),
  );
  const cursorWrite = withSkill.writes.find((write) => write.path.endsWith(`${path.sep}.cursor${path.sep}hooks.json`));
  assert.ok(cursorWrite);
  const cursorJson = JSON.parse(cursorWrite.contents);
  assert.equal(cursorJson.hooks.sessionStart[0].command, "echo start");
  assert.match(cursorJson.hooks.afterFileEdit[0].command, /notify\.js/);
  assert.equal(JSON.stringify(cursorJson).includes("drawbridge-dogfood"), false);
});
