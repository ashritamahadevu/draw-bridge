import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isCliProvider, runCliPrompt } from "../../src/cliRunner";
import type { FileEvent, MasteryEvent, ProfileEvent, ReviewEvent, SettingsEvent } from "../../src/dashboard/protocol";
import { searchProject } from "../../src/memory/codeIndex";
import type { Provider } from "../../src/types";
import type { DashboardDatabase } from "./database";

export type InterviewRole = string;
export type InterviewFeedback = {
  accuracy: string; depth: string; tradeoffs: string; clarity: string;
  summary: string; better: string; score: number;
};
export type InterviewKind = "grill" | "design" | "behavioral";
export type ProbeId = "ownership" | "file" | "alternative" | "limit" | "change" | "evidence";
export type InterviewView = {
  id: string; projectId: string; projectName: string; company: string; role: string; focus: string;
  kind: InterviewKind;
  minutes: 10 | 20 | 30; concepts: string[]; startedAt: number; endsAt: number;
  status: "active" | "complete"; index: number; total: number; modelNote: string | null;
  pending: { title: string; question: string; followUp: boolean; topic: string; concept: string } | null;
  checklist: { id: ProbeId; met: boolean }[];
  stages: { title: string; concepts: string[]; topic: string; turns: { question: string; answer: string }[]; feedback: InterviewFeedback | null }[];
};
export type InterviewSummary = {
  id: string; projectId: string; projectName: string; concepts: string[];
  startedAt: number; status: "active" | "complete"; minutes: number; score: number | null;
};
export type InterviewPrep = {
  projectId: string; projectName: string; interviewDate: string;
  files: { path: string; core: boolean; aiWritten: boolean; concepts: string[]; topic: string }[];
  focus: { concept: string; detail: string }[];
};

type StageId = "pitch" | "architecture" | "weak-spot" | "tradeoff" | "what-if" | "reflection";
type Stage = {
  id: StageId; title: string; focus: "weak" | "general"; concepts: string[]; topic: string;
  lookFor: string; turns: { question: string; answer: string | null }[]; feedback: InterviewFeedback | null;
};
type Brief = {
  projectName: string; interviewDate: string; company: string; role: string; focusText: string;
  files: InterviewPrep["files"];
  edges: { fromPath: string; toPath: string; kind: string }[];
  focus: { concept: string; detail: string }[];
  misses: { concept: string; file: string; note: string }[];
};
type Asked = { topic: string; concept: string };
type TopicItem = { topic: string; concept: string; file: string; due: boolean; weak: boolean };
type Session = {
  id: string; installationId: string; projectId: string; projectName: string;
  company: string; role: string; focusText: string; kind?: InterviewKind; minutes: 10 | 20 | 30; concepts: string[];
  startedAt: number; updatedAt: number; status: "active" | "complete";
  stageIndex: number; maxFollowUps: number; modelNote: string | null;
  asked: Asked[]; brief: Brief; stages: Stage[];
};
type ProbeMiss = { projectId: string; topic: string; probe: ProbeId; at: number };

const PLAN: Record<10 | 20 | 30, { id: StageId; title: string; focus: "weak" | "general" }[]> = {
  10: [
    { id: "pitch", title: "Pitch", focus: "general" },
    { id: "weak-spot", title: "Weak-spot deep-dive", focus: "weak" },
    { id: "tradeoff", title: "Tradeoff", focus: "weak" },
  ],
  20: [
    { id: "pitch", title: "Pitch", focus: "general" },
    { id: "architecture", title: "Architecture trace", focus: "general" },
    { id: "weak-spot", title: "Weak-spot deep-dive", focus: "weak" },
    { id: "tradeoff", title: "Tradeoff", focus: "weak" },
    { id: "what-if", title: "What-if", focus: "weak" },
    { id: "reflection", title: "Reflection", focus: "general" },
  ],
  30: [
    { id: "pitch", title: "Pitch", focus: "general" },
    { id: "architecture", title: "Architecture trace", focus: "weak" },
    { id: "weak-spot", title: "Weak-spot deep-dive", focus: "weak" },
    { id: "tradeoff", title: "Tradeoff", focus: "weak" },
    { id: "what-if", title: "What-if", focus: "weak" },
    { id: "reflection", title: "Reflection", focus: "general" },
  ],
};

const PROBES: Record<InterviewKind, ProbeId[]> = {
  grill: ["ownership", "file", "alternative", "limit", "change"],
  design: ["file", "limit", "change"],
  behavioral: ["ownership", "alternative", "evidence"],
};

export function interviewKind(value: unknown): InterviewKind {
  return value === "design" || value === "behavioral" || value === "grill" ? value : "grill";
}

export function mentionedFiles(answer: string, files: string[]): string[] {
  const hay = answer.toLowerCase();
  return files.filter((file) => {
    const base = file.split("/").pop()?.toLowerCase() ?? file.toLowerCase();
    return hay.includes(file.toLowerCase()) || (base.length > 2 && hay.includes(base));
  });
}

function probeMet(id: ProbeId, answer: string, files: string[]): boolean {
  const text = answer.trim();
  if (id === "ownership") {
    if (/\b(I|I'm|I've|I'd|my)\b/.test(text)) return true;
    return !/\bwe\b/i.test(text) && text.split(/\s+/).filter(Boolean).length >= 12;
  }
  if (id === "file") return files.length === 0 || mentionedFiles(text, files).length > 0;
  if (id === "alternative") return /\b(instead|rather|alternative|could have|versus|vs\.?|rejected)\b/i.test(text);
  if (id === "limit") return /\b(fail|fails|failure|break|breaks|limit|crash|empty|error|bug|grow|grows|scale)\b/i.test(text);
  if (id === "change") return /\b(would change|i'd change|i would|improve|differently|refactor)\b/i.test(text);
  return /\b(because|so that|test|tested|measured|knew|result|worked|passed|saw)\b/i.test(text);
}

export function probesFor(kind: InterviewKind): ProbeId[] {
  return PROBES[kind];
}

export function missingProbe(answer: string, files: string[], kind: InterviewKind = "grill"): ProbeId | null {
  return probesFor(kind).find((id) => !probeMet(id, answer, files)) ?? null;
}

export function answerChecklist(answer: string, files: string[], kind: InterviewKind): { id: ProbeId; met: boolean }[] {
  return probesFor(kind).map((id) => ({ id, met: probeMet(id, answer, files) }));
}

export function probeQuestion(id: ProbeId, file: string, topic: string): string {
  const where = file ? " in " + file : "";
  const about = topic ? " around " + topic : "";
  if (id === "ownership") return `What did you personally change${where}? Name the decision that was yours, not the team's.`;
  if (id === "file") return `Which recorded file does that live in${about}? Name the path.`;
  if (id === "alternative") return `What did you reject instead${about}, and why?`;
  if (id === "limit") return file ? `What fails or breaks first in ${file}${about}? Stay with that file.` : "What fails or breaks first in this project?";
  if (id === "change") return `What would you change now${where}, and which limit does that address?`;
  return `How did you know that worked${about}? Use the evidence you actually had, not a guessed metric.`;
}

export function needsFollowUp(answer: string, asked: number, max: number): boolean {
  if (asked >= max) return false;
  const words = answer.trim().split(/\s+/).filter(Boolean);
  if (words.length < 18) return true;
  return asked === 0 && words.length < 40 && !/\b(because|so that|instead|rather than|trade-?off|in order to)\b/i.test(answer);
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function sessionKind(session: Session): InterviewKind {
  return interviewKind(session.kind);
}

function sessionAnswers(session: Session): string {
  return session.stages.flatMap((stage) => stage.turns.map((turn) => turn.answer ?? "")).filter(Boolean).join("\n");
}

function present(session: Session): InterviewView {
  const current = session.status === "active" ? session.stages[session.stageIndex] : undefined;
  const open = current?.turns.find((turn) => turn.answer === null);
  const kind = sessionKind(session);
  const files = session.brief?.files?.map((file) => file.path) ?? [];
  return {
    id: session.id, projectId: session.projectId, projectName: session.projectName,
    company: session.company || "", role: session.role, focus: session.focusText || "",
    kind,
    minutes: session.minutes, concepts: session.concepts,
    startedAt: session.startedAt, endsAt: session.startedAt + session.minutes * 60000,
    status: session.status,
    index: session.status === "complete" ? PLAN[session.minutes].length : session.stageIndex + 1,
    total: PLAN[session.minutes].length, modelNote: session.modelNote,
    checklist: answerChecklist(sessionAnswers(session), files, kind),
    pending: open ? {
      title: current!.title, question: open.question, followUp: current!.turns.length > 1,
      topic: current!.topic || "", concept: current!.concepts[0] || "",
    } : null,
    stages: session.stages.filter((stage) => stage.feedback).map((stage) => ({
      title: stage.title, concepts: stage.concepts, topic: stage.topic || "",
      turns: stage.turns.filter((turn) => turn.answer !== null).map((turn) => ({ question: turn.question, answer: turn.answer as string })),
      feedback: stage.feedback,
    })),
  };
}

function summary(session: Session): InterviewSummary {
  const scores = session.stages.map((stage) => stage.feedback?.score).filter((score): score is number => typeof score === "number");
  return {
    id: session.id, projectId: session.projectId, projectName: session.projectName,
    concepts: session.concepts, startedAt: session.startedAt, status: session.status,
    minutes: session.minutes, score: scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null,
  };
}

function buildBrief(db: DashboardDatabase, projectId: string, company: string, role: string, focusText: string, selected: string[]): Brief | null {
  const project = db.projects().find((item) => item.id === projectId);
  if (!project) return null;
  const reviews = db.history(500, 0, projectId);
  const paths = new Set(reviews.map((review) => review.filePath).filter((file): file is string => !!file));
  const known = (db.files() as FileEvent[]).filter((file) =>
    (!file.project || file.project.id === projectId) && (paths.size === 0 || paths.has(file.path)));
  const files = known.slice(0, 12).map((file) => ({
    path: file.path, core: file.core === true, aiWritten: file.aiWritten === true,
    concepts: file.concepts.slice(0, 6), topic: file.topic || "",
  }));
  const totals = new Map<string, { score: number; count: number; note: string; file: string }>();
  for (const review of reviews) {
    if (review.score === null) continue;
    for (const concept of review.concepts) {
      const row = totals.get(concept) ?? { score: 0, count: 0, note: "", file: review.filePath ?? "" };
      row.score += review.score; row.count += 1;
      if (!row.note && review.outcome === "fail") row.note = review.misconception || review.feedback;
      if (!row.file && review.filePath) row.file = review.filePath;
      totals.set(concept, row);
    }
  }
  const mastery = new Map((db.mastery() as MasteryEvent[]).map((row) => [row.concept, row.mastery]));
  const focus = [...totals.entries()]
    .map(([concept, row]) => ({ concept, average: row.score / row.count, note: row.note, file: row.file, mastery: mastery.get(concept) ?? 1 }))
    .sort((a, b) => (a.mastery - b.mastery) || (a.average - b.average) || (b.note ? 1 : 0) - (a.note ? 1 : 0))
    .slice(0, 8)
    .map((row) => ({
      concept: row.concept,
      detail: `${Math.round(row.average * 100)}% on checks${row.note ? " · " + clip(row.note, 140) : ""}`,
    }));
  for (const concept of selected) {
    if (!focus.some((item) => item.concept === concept)) focus.unshift({ concept, detail: "Selected for this session" });
  }
  const settings = db.settings() as SettingsEvent | null;
  const profile = db.profile() as ProfileEvent | null;
  const misses = [...totals.entries()]
    .filter(([, row]) => row.note)
    .slice(0, 6)
    .map(([concept, row]) => ({ concept, file: row.file, note: clip(row.note, 300) }));
  return {
    projectName: project.name || "this project", company, role, focusText,
    interviewDate: settings?.interviewDate || profile?.interviewDate || "",
    files, focus: focus.slice(0, 8), misses,
    edges: db.edges().filter((edge) => paths.size === 0 || paths.has(edge.fromPath) || paths.has(edge.toPath)).slice(0, 8),
  };
}

function weakestFile(brief: Brief) {
  const weak = new Set(brief.focus.map((item) => item.concept));
  return [...brief.files].sort((a, b) => rankFile(b, weak) - rankFile(a, weak))[0];
}

function rankFile(file: InterviewPrep["files"][number], weak: Set<string>): number {
  return (file.aiWritten ? 2 : 0) + (file.core ? 1 : 0) + (file.concepts.some((concept) => weak.has(concept)) ? 3 : 0);
}

function topicPool(db: DashboardDatabase, brief: Brief, projectId: string): TopicItem[] {
  const mastery = new Map((db.mastery() as MasteryEvent[]).map((row) => [row.concept, row.mastery]));
  const scores = [...mastery.values()];
  const median = scores.length ? [...scores].sort((a, b) => a - b)[Math.floor(scores.length / 2)] : 1;
  const items: TopicItem[] = [];
  const seen = new Set<string>();
  const add = (topic: string, concept: string, file: string, due: boolean) => {
    const key = topic + "\0" + concept;
    if (!topic || seen.has(key)) return;
    seen.add(key);
    items.push({ topic, concept, file, due, weak: (mastery.get(concept) ?? 1) <= median || brief.focus.some((item) => item.concept === concept) });
  };
  const now = Date.now();
  for (const card of db.recall()) {
    if (card.project && card.project.id !== projectId) continue;
    add(card.topic || "", card.concept, card.filePath ?? brief.files.find((file) => file.topic === card.topic)?.path ?? "", card.dueAt <= now);
  }
  // The file's own topic is usually the last function checked in it, which its card already covers.
  const covered = new Set(items.map((item) => item.file + "\0" + item.concept));
  for (const file of brief.files) if (!covered.has(file.path + "\0" + (file.concepts[0] || ""))) add(file.topic, file.concepts[0] || "", file.path, false);
  const focus = brief.focusText.trim().toLowerCase();
  if (!focus) return items;
  const byTopic = items.filter((item) => item.topic.toLowerCase().includes(focus) || focus.includes(item.topic.toLowerCase()));
  if (byTopic.length) return byTopic;
  const byConcept = items.filter((item) => item.concept.toLowerCase().includes(focus) || focus.includes(item.concept.toLowerCase()));
  return byConcept.length ? byConcept : items;
}

function pickTopic(pool: TopicItem[], asked: Asked[], turn: number): TopicItem | null {
  if (!pool.length) return null;
  const recent = new Set(asked.slice(-2).map((item) => item.topic));
  const lastConcept = asked.at(-1)?.concept;
  let choices = pool.filter((item) => !recent.has(item.topic));
  if (lastConcept && choices.some((item) => item.concept !== lastConcept)) choices = choices.filter((item) => item.concept !== lastConcept);
  if (!choices.length) choices = pool.filter((item) => item.topic !== asked.at(-1)?.topic);
  if (!choices.length) choices = pool;
  const preferred = choices.filter((item) => item.due || item.weak);
  const bag = turn % 10 < 6 && preferred.length ? preferred : choices;
  return [...bag].sort((a, b) => Number(b.due) - Number(a.due) || Number(b.weak) - Number(a.weak))[0];
}

function questionFor(id: StageId, brief: Brief, pick: TopicItem | null, kind: InterviewKind, namedFile: boolean): { question: string; lookFor: string; concepts: string[] } {
  const name = clip(brief.projectName, 80);
  const file = pick?.file ? brief.files.find((item) => item.path === pick.file) ?? weakestFile(brief) : weakestFile(brief);
  const concept = pick?.concept || brief.focus[0]?.concept || file?.concepts[0] || "the core design";
  const topic = pick?.topic || file?.topic || concept;
  const edge = brief.edges.find((item) => file && (item.fromPath === file.path || item.toPath === file.path)) ?? brief.edges[0];
  const where = [brief.company && "at " + brief.company, brief.role && "for a " + brief.role + " interview"].filter(Boolean).join(" ");
  const aim = where ? " Answer as someone interviewing " + where + "." : "";
  if (id === "pitch") return {
    concepts: ["project"],
    question: `Tell me about ${name} in about 60 seconds. What does it do, who is it for, and what did you personally own?${aim}`,
    lookFor: `A short pitch tied to this project. Files DrawBridge has seen: ${brief.files.map((item) => item.path).join(", ") || "none recorded"}.`,
  };
  if (kind === "behavioral") {
    const story: Record<Exclude<StageId, "pitch">, string> = {
      architecture: `In ${name}, what did you personally do? Separate your part from the team's.${aim}`,
      "weak-spot": `What did you consider and reject in ${name}, and why?${aim}`,
      tradeoff: `How did you know that choice worked in ${name}? Use the evidence you actually had.${aim}`,
      "what-if": `What would you do differently in ${name} now? Stay with this same story.${aim}`,
      reflection: `What was the hardest part of ${name} for you to own?${aim}`,
    };
    return { concepts: ["ownership"], question: story[id], lookFor: "One project story. The student's own action, a rejected option, and how they knew. No invented metric." };
  }
  const trace = {
    concepts: file?.concepts.slice(0, 2) ?? [concept],
    question: edge
      ? `In ${name}, walk me through what happens between ${edge.fromPath} and ${edge.toPath}. Which file owns which decision?${aim}`
      : `Walk me through one core action in ${name}, from the entry point to the data it writes.${aim}`,
    lookFor: "Name the files in this project in order, what each one is responsible for, and what data crosses the boundary.",
  };
  if ((id === "tradeoff" || id === "what-if") && (!file || !namedFile)) return trace;
  if (id === "architecture") return {
    concepts: file?.concepts.slice(0, 2) ?? [concept],
    question: edge
      ? `In ${name}, walk me through what happens between ${edge.fromPath} and ${edge.toPath}. Which file owns which decision?${aim}`
      : `Walk me through one core action in ${name}, from the entry point to the data it writes.${aim}`,
    lookFor: "Name the files in this project in order, what each one is responsible for, and what data crosses the boundary.",
  };
  if (id === "weak-spot") return {
    concepts: [concept],
    question: file
      ? `In ${file.path}, how does ${topic} actually work? What happens on the failure path?${aim}`
      : `In ${name}, how does ${topic} work, and what fails if you get ${concept} wrong?${aim}`,
    lookFor: `The behavior of ${topic} in ${file?.path || name}. ${brief.misses.find((miss) => miss.concept === concept)?.note ?? "Use the recorded code, not a generic definition of " + concept + "."}`,
  };
  if (id === "tradeoff") return {
    concepts: [concept],
    question: `In ${file?.path || name}, why was ${topic} built this way instead of the obvious alternative? What breaks first as the project grows?${aim}`,
    lookFor: `A choice in ${topic}, one rejected alternative, and a concrete limit in this codebase.`,
  };
  if (id === "what-if") return {
    concepts: [concept],
    question: file
      ? `Users report a bug in ${topic} inside ${file.path}. Where in that file do you look first, and what do you check before changing code?${aim}`
      : `Users report wrong behavior around ${topic} in ${name}. Where do you look first?${aim}`,
    lookFor: "A first place in the recorded file, the invariant they would verify, and what evidence would confirm it.",
  };
  return {
    concepts: ["ownership"],
    question: `What was the hardest part of ${name} for you to own? Where did you use AI, and which part of the code did you still have to understand yourself?${aim}`,
    lookFor: "A specific part of this project, an honest account of AI use, and what the student can explain from the code.",
  };
}

function codeContext(dataDir: string, projectId: string, query: string): string {
  const hits = searchProject(dataDir, projectId, query, 3);
  if (!hits.length) return "";
  return hits.map((hit) => hit.path + ":" + hit.startLine + " " + hit.name + "\n" + hit.text).join("\n---\n");
}

function blankStage(spec: { id: StageId; title: string; focus: "weak" | "general" }, brief: Brief, pick: TopicItem | null, kind: InterviewKind, namedFile: boolean): Stage {
  const written = questionFor(spec.id, brief, pick, kind, namedFile);
  return { ...spec, concepts: written.concepts, topic: kind === "behavioral" ? "" : (pick?.topic ?? ""), lookFor: written.lookFor, turns: [{ question: written.question, answer: null }], feedback: null };
}

function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced?.[1]?.trim() ?? text;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

export function gradeFromMap(answer: string, lookFor: string, files: string[]): InterviewFeedback {
  const text = answer.trim();
  const words = text.split(/\s+/).filter(Boolean);
  const mentioned = files.filter((file) => {
    const base = file.split("/").pop()?.toLowerCase() ?? file.toLowerCase();
    const hay = text.toLowerCase();
    return hay.includes(file.toLowerCase()) || (base.length > 2 && hay.includes(base));
  });
  const why = /\b(because|so that|instead|rather than|trade-?off|in order to)\b/i.test(text);
  const options = /\b(instead|rather|alternative|could have|versus|vs\.?)\b/i.test(text);
  let score = 0.25;
  if (words.length >= 25) score += 0.2;
  if (words.length >= 50) score += 0.1;
  if (mentioned.length) score += 0.2;
  if (why) score += 0.15;
  if (options) score += 0.1;
  score = Math.min(1, Math.round(score * 100) / 100);
  return {
    accuracy: mentioned.length
      ? `You named ${mentioned[0]}. This grade only has the recorded file map, so check that claim against the file before a real interview.`
      : "You did not name a file from the recorded map, so this answer is not tied to the code DrawBridge has seen.",
    depth: why ? "You gave a reason, which is what an interviewer is listening for." : "Add why, not only what. Name the cause and the result.",
    tradeoffs: options ? "You named another option." : "Name one other option and what would change if you used it.",
    clarity: words.length > 90 ? "Lead with the answer, then one example. Cut the rest." : words.length < 18 ? "Too short. Use a few spoken sentences." : "The length is about right for a spoken answer.",
    summary: (score >= 0.7 ? "This shape would hold up if the details match the code." : "A stronger answer is more specific and includes a tradeoff.") + " Graded from the project map.",
    better: lookFor, score,
  };
}

const PROVIDERS = new Set(["openai", "anthropic", "gemini", "ollama", "claude-cli", "cursor-cli", "codex-cli", "gemini-cli", "copilot-cli"]);

function readKey(provider: string, keyDir: string): string | null {
  const env: Record<string, string | undefined> = {
    openai: process.env.OPENAI_API_KEY, anthropic: process.env.ANTHROPIC_API_KEY, gemini: process.env.GEMINI_API_KEY,
  };
  const fromEnv = process.env.DRAWBRIDGE_LLM_KEY || env[provider];
  if (fromEnv?.trim()) return fromEnv.trim();
  try {
    const file = fs.readFileSync(path.join(keyDir, "llm-key"), "utf8").trim();
    return file || null;
  } catch { return null; }
}

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<string | null> {
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  if (!response.ok) return null;
  return response.text();
}

async function llmText(provider: string, model: string, prompt: string, keyDir: string): Promise<string | null> {
  if (!PROVIDERS.has(provider)) return null;
  const chosen = model.trim();
  try {
    if (provider === "ollama") {
      const raw = await postJson("http://127.0.0.1:11434/api/chat", { "Content-Type": "application/json" }, {
        model: chosen || "qwen2.5-coder:7b", messages: [{ role: "user", content: prompt }], stream: false, format: "json",
      });
      if (!raw) return null;
      const content = (JSON.parse(raw) as { message?: { content?: string } }).message?.content;
      return content || null;
    }
    const named = provider as Provider;
    if (isCliProvider(named)) {
      return (await runCliPrompt(named, prompt, chosen, 90000)).text;
    }
    const key = readKey(provider, keyDir);
    if (!key) return null;
    if (provider === "openai") {
      const raw = await postJson("https://api.openai.com/v1/chat/completions", { Authorization: "Bearer " + key, "Content-Type": "application/json" }, {
        model: chosen || "gpt-4o-mini", temperature: 0.2, response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      });
      if (!raw) return null;
      return (JSON.parse(raw) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content ?? null;
    }
    if (provider === "anthropic") {
      const raw = await postJson("https://api.anthropic.com/v1/messages", { "x-api-key": key, "anthropic-version": "2023-06-01", "Content-Type": "application/json" }, {
        model: chosen || "claude-3-5-haiku-latest", max_tokens: 2500, temperature: 0.2,
        messages: [{ role: "user", content: prompt }],
      });
      if (!raw) return null;
      return (JSON.parse(raw) as { content?: { text?: string }[] }).content?.[0]?.text ?? null;
    }
    const raw = await postJson(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosen || "gemini-flash-latest")}:generateContent?key=${encodeURIComponent(key)}`, { "Content-Type": "application/json" }, {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
    });
    if (!raw) return null;
    return (JSON.parse(raw) as { candidates?: { content?: { parts?: { text?: string }[] } }[] }).candidates?.[0]?.content?.parts?.[0]?.text ?? null;
  } catch { return null; }
}

function turnPrompt(brief: Brief, stage: Stage, excerpts: string): string {
  const aim = [brief.company && "Company: " + brief.company, brief.role && "Role: " + brief.role, brief.focusText && "Focus: " + brief.focusText].filter(Boolean).join("\n");
  return `You are a skeptical interviewer${brief.interviewDate ? " for a loop on " + brief.interviewDate : ""}.
Write ONE spoken question about this student's project. Ask about the named topic in the named file. Do not ask for a textbook definition of the concept.
Use only the map and code excerpts. Do not invent files, functions, teammates, metrics, or components that are not listed. If the excerpt is empty, ask them to walk the recorded file by name.
Return JSON {"question":"...","lookFor":"what a strong answer about this code must cover"}
Shape: ${stage.id} (${stage.title})
Topic: ${stage.topic || "project pitch"}
Concept: ${stage.concepts.join(", ")}
${aim}
Map: ${JSON.stringify({ project: brief.projectName, files: brief.files, edges: brief.edges, weak: brief.focus, misses: brief.misses })}
Code excerpts:
${excerpts || "none indexed"}`;
}

async function gradeStage(session: Session, stage: Stage, keyDir: string, settings: SettingsEvent | null, excerpts: string): Promise<InterviewFeedback> {
  const transcript = stage.turns.filter((turn) => turn.answer).map((turn) => `Q: ${turn.question}\nA: ${turn.answer}`).join("\n");
  const files = session.brief.files.map((file) => file.path);
  const fallback = gradeFromMap(stage.turns.map((turn) => turn.answer ?? "").join("\n"), stage.lookFor, files);
  if (!settings?.provider) return fallback;
  const raw = await llmText(settings.provider, settings.model || "", `Grade one interview answer about this student's code. Compare claims to the excerpts and the project map. If they assert a mechanism the excerpt does not support, say so. Do not invent code. Score 0 to 1.
Return JSON {"accuracy":"","depth":"","tradeoffs":"","clarity":"","summary":"","better":"","score":0.5}
Stage: ${stage.title}
Topic: ${stage.topic}
What a strong answer covers: ${stage.lookFor}
Company: ${session.company}  Role: ${session.role}  Focus: ${session.focusText}
Map: ${JSON.stringify({ files: session.brief.files, misses: session.brief.misses })}
Code excerpts:
${excerpts || "none indexed"}
Transcript:
${transcript}`, keyDir);
  const parsed = raw ? extractJson(raw) as Partial<InterviewFeedback> | null : null;
  if (!parsed || typeof parsed.summary !== "string" || typeof parsed.score !== "number" || parsed.score < 0 || parsed.score > 1) return fallback;
  const text = (value: unknown, empty: string) => typeof value === "string" && value.trim() ? clip(value.trim(), 2000) : empty;
  return {
    accuracy: text(parsed.accuracy, fallback.accuracy), depth: text(parsed.depth, fallback.depth),
    tradeoffs: text(parsed.tradeoffs, fallback.tradeoffs), clarity: text(parsed.clarity, fallback.clarity),
    summary: text(parsed.summary, fallback.summary), better: text(parsed.better, stage.lookFor),
    score: Math.round(parsed.score * 100) / 100,
  };
}

function load(db: DashboardDatabase, id: string): Session | null {
  const raw = db.loadInterviews().find((item) => {
    try { return (JSON.parse(item) as Session).id === id; } catch { return false; }
  });
  return raw ? JSON.parse(raw) as Session : null;
}

function save(db: DashboardDatabase, session: Session): void {
  session.updatedAt = Date.now();
  db.saveInterview(session.id, session.installationId, session.projectId, session.startedAt, session.updatedAt, session.status, JSON.stringify(session));
}

async function writeQuestion(stage: Stage, brief: Brief, keyDir: string, settings: SettingsEvent | null, dataDir: string, projectId: string): Promise<string | null> {
  const excerpts = codeContext(dataDir, projectId, [stage.topic, stage.concepts.join(" "), stage.lookFor].join(" "));
  if (!settings?.provider) return excerpts;
  const raw = await llmText(settings.provider, settings.model || "", turnPrompt(brief, stage, excerpts), keyDir);
  const parsed = raw ? extractJson(raw) as { question?: unknown; lookFor?: unknown } | null : null;
  if (parsed && typeof parsed.question === "string" && parsed.question.trim().length >= 8) {
    stage.turns[0].question = clip(parsed.question.trim(), 800);
    if (typeof parsed.lookFor === "string" && parsed.lookFor.trim()) stage.lookFor = clip(parsed.lookFor.trim(), 800);
  }
  return excerpts;
}

function nextStage(db: DashboardDatabase, brief: Brief, projectId: string, minutes: 10 | 20 | 30, index: number, asked: Asked[], kind: InterviewKind, namedFile: boolean): Stage | null {
  const spec = PLAN[minutes][index];
  if (!spec) return null;
  const pick = spec.id === "pitch" || kind === "behavioral" ? null : pickTopic(topicPool(db, brief, projectId), asked, index);
  return blankStage(spec, brief, pick, kind, namedFile);
}

function missPath(keyDir: string): string {
  return path.join(keyDir, "interview-misses.json");
}

function readMisses(keyDir: string): ProbeMiss[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(missPath(keyDir), "utf8")) as ProbeMiss[];
    return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.projectId === "string" && typeof item.probe === "string") : [];
  } catch { return []; }
}

function writeMisses(keyDir: string, misses: ProbeMiss[]): void {
  fs.writeFileSync(missPath(keyDir), JSON.stringify(misses));
}

function rememberMiss(keyDir: string, projectId: string, topic: string, probe: ProbeId | null): void {
  const rest = readMisses(keyDir).filter((item) => item.projectId !== projectId);
  if (probe) rest.push({ projectId, topic, probe, at: Date.now() });
  writeMisses(keyDir, rest);
}

function openMiss(keyDir: string, projectId: string): ProbeMiss | null {
  return readMisses(keyDir).find((item) => item.projectId === projectId) ?? null;
}

function fileForTopic(db: DashboardDatabase, projectId: string, brief: Brief, topic: string): string {
  return brief.files.find((file) => file.topic === topic)?.path
    || db.recall().find((card) => card.topic === topic && card.project?.id === projectId)?.filePath
    || brief.files[0]?.path || "";
}

function writePrepBrief(keyDir: string, session: Session): void {
  const kind = sessionKind(session);
  const files = session.brief.files.map((file) => file.path);
  const missed = missingProbe(sessionAnswers(session), files, kind);
  const stored = openMiss(keyDir, session.projectId);
  const missedProbe = missed
    ? { probe: missed, topic: session.stages.at(-1)?.topic || stored?.topic || "", projectId: session.projectId }
    : stored && sessionAnswers(session).trim() === ""
      ? { probe: stored.probe, topic: stored.topic, projectId: stored.projectId }
      : null;
  fs.writeFileSync(path.join(keyDir, "prep-brief.json"), JSON.stringify({
    company: session.company, role: session.role, focus: session.focusText, projectId: session.projectId,
    projectName: session.projectName, updatedAt: Date.now(), kind, probes: probesFor(kind), missedProbe,
  }));
}

export function interviewPrep(db: DashboardDatabase, projectId: string): { status: number; body: unknown } {
  const brief = buildBrief(db, projectId, "", "", "", []);
  if (!brief) return { status: 404, body: { error: "That project has no saved checks yet." } };
  const prep: InterviewPrep = {
    projectId, projectName: brief.projectName, interviewDate: brief.interviewDate, files: brief.files, focus: brief.focus,
  };
  return { status: 200, body: { prep } };
}

export function interviewList(db: DashboardDatabase): { interviews: InterviewSummary[] } {
  return { interviews: db.loadInterviews().map((raw) => summary(JSON.parse(raw) as Session)) };
}

export function interviewRead(db: DashboardDatabase, id: string): { status: number; body: unknown } {
  const session = load(db, id);
  if (!session) return { status: 404, body: { error: "Interview not found" } };
  return { status: 200, body: { interview: present(session) } };
}

function textField(value: unknown, max: number): string {
  return typeof value === "string" ? clip(value.trim(), max) : "";
}

export async function interviewStart(db: DashboardDatabase, keyDir: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const input = body as { projectId?: unknown; concepts?: unknown; minutes?: unknown; role?: unknown; company?: unknown; focus?: unknown; kind?: unknown };
  const minutes = input?.minutes === 10 || input?.minutes === 30 ? input.minutes : input?.minutes === 20 ? 20 : null;
  const company = textField(input?.company, 80);
  const role = textField(input?.role, 80);
  const focusText = textField(input?.focus, 240);
  const kind = interviewKind(input?.kind);
  const concepts = Array.isArray(input?.concepts) ? input.concepts.filter((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 80).slice(0, 8) : [];
  if (typeof input?.projectId !== "string" || !minutes) return { status: 400, body: { error: "Choose a project and a 10, 20, or 30 minute session." } };
  const brief = buildBrief(db, input.projectId, company, role, focusText, concepts);
  if (!brief) return { status: 404, body: { error: "That project has no saved checks yet." } };
  const first = nextStage(db, brief, input.projectId, minutes, 0, [], kind, false);
  if (!first) return { status: 500, body: { error: "Could not start the interview." } };
  const waiting = openMiss(keyDir, input.projectId);
  if (waiting) {
    first.turns[0].question = probeQuestion(waiting.probe, fileForTopic(db, input.projectId, brief, waiting.topic), waiting.topic);
    first.lookFor = "The probe missed last time: " + waiting.probe + ".";
  }
  const settings = db.settings() as SettingsEvent | null;
  if (!waiting) await writeQuestion(first, brief, keyDir, settings, keyDir, input.projectId);
  const modelNote = settings?.provider ? null : "Questions came from your project map. Set the provider in Settings to use your model.";
  const now = Date.now();
  const session: Session = {
    id: randomUUID(), installationId: db.interviewOwner(), projectId: input.projectId, projectName: brief.projectName,
    company, role, focusText, kind, minutes,
    concepts: concepts.length ? concepts : [...new Set(first.concepts)].slice(0, 8),
    startedAt: now, updatedAt: now, status: "active", stageIndex: 0,
    maxFollowUps: minutes === 10 ? 1 : 2, modelNote, asked: [], brief, stages: [first],
  };
  save(db, session);
  writePrepBrief(keyDir, session);
  return { status: 200, body: { interview: present(session) } };
}

export async function interviewAnswer(db: DashboardDatabase, keyDir: string, id: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const session = load(db, id);
  if (!session) return { status: 404, body: { error: "Interview not found" } };
  if (session.status !== "active") return { status: 409, body: { error: "This interview is already finished." } };
  const answer = typeof (body as { answer?: unknown })?.answer === "string" ? (body as { answer: string }).answer.trim() : "";
  if (!answer || answer.length > 8000) return { status: 400, body: { error: "Write an answer first." } };
  const stage = session.stages[session.stageIndex];
  const open = stage?.turns.find((turn) => turn.answer === null);
  if (!stage || !open) return { status: 409, body: { error: "This interview has no open question." } };
  open.answer = answer;
  const expired = Date.now() >= session.startedAt + session.minutes * 60000;
  const asked = stage.turns.filter((turn) => turn.answer !== null).length - 1;
  const kind = sessionKind(session);
  const files = session.brief.files.map((file) => file.path);
  const covered = stage.turns.map((turn) => turn.answer ?? "").filter(Boolean).join("\n");
  const probe = missingProbe(covered, files, kind);
  if (!expired && asked < session.maxFollowUps && (needsFollowUp(answer, asked, session.maxFollowUps) || probe)) {
    const file = fileForTopic(db, session.projectId, session.brief, stage.topic);
    stage.turns.push({ question: probeQuestion(probe ?? "ownership", file, stage.topic), answer: null });
    save(db, session);
    writePrepBrief(keyDir, session);
    return { status: 200, body: { interview: present(session) } };
  }
  const excerpts = codeContext(keyDir, session.projectId, [stage.topic, stage.concepts.join(" "), stage.lookFor].join(" "));
  stage.feedback = await gradeStage(session, stage, keyDir, db.settings() as SettingsEvent | null, excerpts);
  if (!session.asked) session.asked = [];
  if (stage.topic) session.asked.push({ topic: stage.topic, concept: stage.concepts[0] || "" });
  const namedFile = mentionedFiles(sessionAnswers(session), files).length > 0;
  const following = !expired ? nextStage(db, session.brief, session.projectId, session.minutes, session.stageIndex + 1, session.asked, kind, namedFile) : null;
  if (following) {
    await writeQuestion(following, session.brief, keyDir, db.settings() as SettingsEvent | null, keyDir, session.projectId);
    session.stages.push(following);
    session.stageIndex += 1;
  } else {
    session.status = "complete";
    session.stageIndex = session.stages.length;
    const miss = missingProbe(sessionAnswers(session), files, kind);
    rememberMiss(keyDir, session.projectId, session.stages.map((item) => item.topic).filter(Boolean).at(-1) || "", miss);
  }
  save(db, session);
  writePrepBrief(keyDir, session);
  return { status: 200, body: { interview: present(session) } };
}
