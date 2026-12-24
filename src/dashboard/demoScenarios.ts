import { createHash } from "node:crypto";
import type { DashboardEvent } from "./protocol";

export const demoScenarios = ["fresh", "steady", "decay", "strong", "struggling"] as const;
export type DemoScenario = (typeof demoScenarios)[number];

const files = [
  ["src/server.ts", "api-semantics", "boot()"],
  ["src/app.ts", "control-flow", "createApp()"],
  ["src/auth/session.ts", "error-handling", "requireUser()"],
  ["src/db/client.ts", "io", "query()"],
  ["src/db/users.ts", "io", "findUser()"],
  ["src/routes/courses.ts", "control-flow", "mountCourses()"],
  ["src/routes/grades.ts", "control-flow", "mountGrades()"],
  ["src/services/catalog.ts", "data-structures", "listCourses()"],
  ["src/services/grades.ts", "complexity", "recordGrade()"],
  ["src/util/math.ts", "complexity", "average()"],
] as const;

const edges: Record<string, [string, "call" | "import"][]> = {
  "src/server.ts": [["src/app.ts", "call"], ["src/app.ts", "import"]],
  "src/app.ts": [["src/routes/courses.ts", "call"], ["src/routes/grades.ts", "call"], ["src/db/client.ts", "import"]],
  "src/routes/grades.ts": [["src/services/grades.ts", "call"], ["src/auth/session.ts", "import"]],
  "src/services/grades.ts": [["src/util/math.ts", "call"], ["src/db/client.ts", "import"]],
  "src/auth/session.ts": [["src/db/users.ts", "call"]],
  "src/db/users.ts": [["src/db/client.ts", "call"]],
};

export function isDemoScenario(value: unknown): value is DemoScenario {
  return typeof value === "string" && (demoScenarios as readonly string[]).includes(value);
}

export function demoEvents(name: DemoScenario, now = Date.now()): DashboardEvent[] {
  const id = "demo-" + name;
  const project = { id: "demo-" + name, name: label(name) };
  const day = 86400000;
  const events: DashboardEvent[] = [];
  const levels = percents(name);
  const mastery = masteryFor(name);
  for (let week = 0; week < levels.length; week++) {
    const at = now - (levels.length - 1 - week) * 7 * day;
    files.forEach(([file, concept, topic], index) => {
      if (name === "fresh" && index > 2) return;
      const score = clamp(levels[week] + (index % 5) * 0.04 - 0.08);
      const bypassWeek = name === "struggling" && week < 2;
      const outcome = bypassWeek ? "bypass" : score >= 0.6 ? "pass" : "fail";
      events.push({
        schemaVersion: 1, type: "review.recorded", eventId: id + "-r-" + week + "-" + index,
        installationId: id, occurredAt: at, project, concepts: [concept], topic,
        question: "What does " + topic + " do?", answer: outcome === "bypass" ? "" : "It handles " + concept + ".",
        feedback: outcome === "pass" ? "That covers the main idea." : "The main idea is missing.",
        misconception: "", outcome, score: outcome === "bypass" ? null : score,
        source: "agent", mode: "free-text", shape: "chunk", groupId: id + "-g-" + week,
        filePath: file, retries: 0, masteryAfter: outcome === "bypass" ? null : score,
      });
    });
  }
  if (name !== "fresh") {
    for (let index = 0; index < 2; index++) {
      const [file, concept, topic] = files[index];
      events.push({
        schemaVersion: 1, type: "review.recorded", eventId: id + "-followup-" + index,
        installationId: id, occurredAt: now - day, project, concepts: [concept], topic,
        question: "Recall " + topic, answer: "It handles " + concept + ".",
        feedback: "Follow-up recorded.", misconception: "", outcome: "pass",
        score: name === "decay" ? 0.3 : 0.9, source: "recall", mode: "free-text", shape: "general",
        groupId: id + "-followup-" + index, filePath: file, retries: 0, masteryAfter: name === "decay" ? 0.3 : 0.9,
      });
    }
  }
  for (const [concept, value] of Object.entries(mastery)) {
    events.push({
      schemaVersion: 1, type: "mastery.updated", eventId: id + "-m-" + concept, installationId: id,
      occurredAt: now, concept, mastery: value, elo: 1000 + Math.round(value * 400), attempts: 4, lastSeen: now,
    });
  }
  const reviewed = name === "decay" ? now - 6 * day : name === "struggling" ? now - 12 * day : now - day;
  const dueAt = name === "decay" || name === "struggling" ? now - day : now + 6 * day;
  for (const [file, concept, topic] of files.slice(0, name === "fresh" ? 0 : name === "strong" ? 1 : 4)) {
    events.push({
      schemaVersion: 1, type: "recall.updated", eventId: id + "-c-" + topic, installationId: id, occurredAt: reviewed,
      concept, topic: topic.replace("()", ""), cardId: createHash("sha256").update(id + file + topic).digest("hex").slice(0, 32),
      filePath: file, project, ease: 2.4, intervalDays: name === "decay" ? 1 : 8, repetitions: 3,
      dueAt, stability: name === "decay" || name === "struggling" ? 8 : 24, difficulty: 4, lastReview: reviewed,
    });
  }
  for (const [file, concept, topic] of files) {
    if (name === "fresh" && file !== "src/app.ts") continue;
    events.push({
      schemaVersion: 1, type: "file.updated", eventId: id + "-f-" + file, installationId: id, occurredAt: now,
      path: file, concepts: [concept], topic, passed: true, aiWritten: true, core: true,
      complexity: 3, centrality: 0.4, updatedAt: now, project,
    });
  }
  for (const [fromPath, list] of Object.entries(edges)) {
    if (name === "fresh") continue;
    events.push({
      schemaVersion: 1, type: "file.edges", eventId: id + "-e-" + fromPath, installationId: id, occurredAt: now,
      fromPath, edges: list.map(([toPath, kind]) => ({ toPath, kind })), project,
    });
  }
  events.push({
    schemaVersion: 1, type: "settings.updated", eventId: id + "-settings", installationId: id,
    occurredAt: now, updatedAt: now, enabled: true, charThreshold: 200, minAnswerLength: 15,
    provider: "claude-cli", model: "", gradingMode: "free-text", nonCriticalPassFraction: 0.5,
    maxFollowups: 3,
    checkPreset: name === "struggling" ? "quick" : "standard",
    agentPause: true,
    preferredLanguage: "", strictness: name === "strong" ? "strict" : "standard", examDate: "", interviewDate: "",
  });
  return events;
}

function label(name: DemoScenario): string {
  return { fresh: "Fresh start", steady: "Steady, no decay", decay: "Recall decay", strong: "Strong", struggling: "Struggling" }[name];
}

function percents(name: DemoScenario): number[] {
  if (name === "fresh") return [0.55];
  if (name === "strong") return [0.7, 0.75, 0.8, 0.84, 0.88, 0.9];
  if (name === "struggling") return [0.45, 0.4, 0.32, 0.28, 0.22, 0.18];
  return [0.32, 0.4, 0.48, 0.55, 0.62, 0.58];
}

function masteryFor(name: DemoScenario): Record<string, number> {
  if (name === "fresh") return { "control-flow": 0.35, "api-semantics": 0.3 };
  if (name === "struggling") return { "control-flow": 0.5, "api-semantics": 0.48, io: 0.46, complexity: 0.45, "error-handling": 0.47 };
  if (name === "decay") return { "control-flow": 0.8, "api-semantics": 0.78, "data-structures": 0.77, io: 0.76, "error-handling": 0.5, complexity: 0.48 };
  if (name === "steady") return { "control-flow": 0.82, "api-semantics": 0.8, "data-structures": 0.81, io: 0.79, "error-handling": 0.78, complexity: 0.8 };
  return {
    "control-flow": 0.94, "api-semantics": 0.92, "data-structures": 0.91, io: 0.9,
    "error-handling": 0.9, complexity: 0.88, types: 0.93, recursion: 0.91,
  };
}

function clamp(value: number): number {
  return Math.max(0, Math.min(1, Math.round(value * 100) / 100));
}
