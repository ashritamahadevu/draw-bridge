import * as vscode from "vscode";
import { generateQuestion, getJudgeConfigId } from "./llm";
import { dueConcepts, getCards, getMastery } from "./memory/remember";
import { recordPrepSet } from "./dashboard/service";
import { queuePrepSet } from "./memory/sync";
import { searchCode } from "./memory/rag";
import { runSession } from "./quiz";
import type { GeneratedQuestion } from "./types";
import { hasFeature } from "./license/entitlement";
import { offerUpgrade } from "./license/session";

function projectName(): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.name;
  return folder ?? "this project";
}

export async function buildPrepSet(context: vscode.ExtensionContext, kind: "interview" | "exam"): Promise<void> {
  if (kind === "interview" && !hasFeature("interview")) {
    await offerUpgrade("Interview prep is part of DrawBridge Pro.");
    return;
  }
  const weak = getMastery(context).slice().sort((a, b) => a.mastery - b.mastery).slice(0, 3);
  const hits = searchCode(context, weak.map((row) => row.concept).join(" ") || "main", 3);
  const questions = [];
  for (const hit of hits) {
    try {
      const question = await generateQuestion({
        context,
        snippet: hit.text,
        language: "",
        mode: "free-text",
      });
      questions.push({
        question: question.question,
        referenceAnswer: question.referenceAnswer,
        conceptTags: question.conceptTags,
        excerpt: hit.text.slice(0, 400),
        path: hit.path,
      });
    } catch {
      // Skip.
    }
  }
  if (questions.length === 0) {
    void vscode.window.showWarningMessage("Comprehension Guard: index the codebase before building a prep set.");
    return;
  }
  queuePrepSet(context, kind, projectName(), questions);
  void recordPrepSet(context, kind, projectName(), questions);
  void vscode.window.showInformationMessage(
    "Comprehension Guard: saved a " + kind + " prep set (" + questions.length + " questions). judge " + getJudgeConfigId(),
  );
}

export async function offerLoginRecall(context: vscode.ExtensionContext): Promise<void> {
  const due = dueConcepts(context);
  const card = due.find((item) => item.topic);
  if (!card?.topic) {
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    "Review " + card.topic + "? It is due based on your last check.",
    "Review",
    "Later",
  );
  if (choice !== "Review") {
    return;
  }
  await startRecall(context, card.topic);
}

export async function startRecall(context: vscode.ExtensionContext, topic: string): Promise<void> {
  const card = getCards(context).find((item) => item.topic === topic);
  if (!card?.topic) {
    void vscode.window.showWarningMessage("Comprehension Guard: that review topic is not on this computer.");
    return;
  }
  const snippet = [
    "Spaced review. No project source is available.",
    "Topic: " + card.topic,
    "Parent concept: " + card.concept,
    "Ask about this specific topic. Do not ask a general question about the parent concept.",
  ].join("\n");
  const kinds = ["multiple-choice", "free-text", "ordering"] as const;
  const built = await Promise.all(kinds.map(async (kind) => {
    try {
      return await generateQuestion({
        context,
        snippet,
        language: "",
        mode: kind === "multiple-choice" ? "multiple-choice" : "free-text",
        kind,
      });
    } catch {
      return null;
    }
  }));
  const questions = built.filter((question): question is GeneratedQuestion => question !== null);
  if (questions.length === 0) {
    void vscode.window.showWarningMessage("Comprehension Guard: could not write the review questions.");
    return;
  }
  await runSession(context, {
    snippet,
    questions,
    source: "recall",
    topic: card.topic,
    recall: true,
  });
}
