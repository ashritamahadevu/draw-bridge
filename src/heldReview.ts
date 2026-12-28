import type { AgentEdit } from "./agentProtocol";
import { normPath } from "./agentProtocol";
import { analyzeFile } from "./sizing/analyze";
import { chunkSizeFor, conceptOf, planPreset, type LearnerPreferences } from "./sizing/chunkPolicy";
import { allowedKindsFor, planGoals } from "./sizing/goals";
import { draftPlan } from "./sizing/plan";
import { questionContext } from "./sizing/questionContext";
import { unitsTouchedByEdit } from "./sizing/touched";
import type { QuestionType, UnitFact } from "./sizing/types";
import type { QuestionGoal, QuestionKind } from "./types";

/**
 * How a finished agent change is checked.
 * A general check keeps the code out of the editor until the questions pass.
 * A chunk check highlights each planned unit in place.
 * In both cases the tree-sitter plan decides how many questions and which type.
 */
export type CheckShape = "general" | "chunks";

export type CodeChunk = {
  filePath: string;
  unit: string;
  code: string;
  startLine: number;
  endLine: number;
  fact: UnitFact;
  /** Unset. The model chooses the question kind. */
  questionType?: QuestionType;
  goal: QuestionGoal;
  concept: string;
  context: string;
};

export type PlannedCheck = {
  /** One entry per plan slot, in the plan's order. */
  chunks: CodeChunk[];
  /** True when tree-sitter found at least one unit, even if none earned a question. */
  sawUnits: boolean;
};

/** Quick and lenient checks cover the whole change. The others walk it chunk by chunk. */
export function checkShapeFor(prefs: LearnerPreferences): CheckShape {
  return chunkSizeFor(prefs) === "file" ? "general" : "chunks";
}

/** One held edit per file: the original text, and the file after the agent finished. */
export function collapseEdits(edits: readonly AgentEdit[]): AgentEdit[] {
  const byPath = new Map<string, AgentEdit>();
  for (const edit of edits) {
    const key = normPath(edit.filePath);
    const prior = byPath.get(key);
    if (!prior) {
      byPath.set(key, edit);
      continue;
    }
    const previous = prior.restore?.previous ?? edit.restore?.previous;
    const next = edit.restore?.next ?? edit.next ?? prior.restore?.next ?? prior.next;
    byPath.set(key, {
      ...edit,
      snippet: joinSnippet(prior.snippet, edit.snippet),
      hunks: [...prior.hunks, ...edit.hunks],
      // Only the first write can create the file. Removing it later must not lose an older version.
      created: prior.created,
      next: edit.next ?? prior.next,
      restore: previous !== undefined && next !== undefined ? { previous, next } : edit.restore ?? prior.restore,
    });
  }
  return [...byPath.values()];
}

/**
 * Questions for a finished change.
 * Tree-sitter scores the generated units, and `draftPlan` picks how many fit
 * the preset. Units that score zero are left out. `planGoals` then picks what each
 * question tests from the student's mastery. It never changes how many there are.
 */
export async function planForEdits(
  edits: readonly AgentEdit[],
  prefs: LearnerPreferences,
): Promise<PlannedCheck> {
  const units: UnitFact[] = [];
  const surroundings = new Map<UnitFact, { units: UnitFact[]; request?: string }>();
  let sawUnits = false;
  for (const edit of collapseEdits(edits)) {
    const source = edit.next ?? edit.restore?.next ?? edit.snippet;
    if (!source.trim()) {
      continue;
    }
    const analysis = await analyzeFile(edit.filePath, source);
    if (analysis.units.length > 0) {
      sawUnits = true;
    }
    const touched = unitsTouchedByEdit(analysis.units, {
      snippet: edit.snippet,
      hunks: edit.hunks,
      created: edit.created,
    });
    for (const unit of touched) {
      surroundings.set(unit, { units: analysis.units, request: edit.userPrompt?.trim() || undefined });
    }
    units.push(...touched);
  }
  const plan = draftPlan(units, planPreset(prefs));
  const planned = plan.slots.flatMap((slot) => {
    const fact = units.find((unit) => unit.file === slot.file && unit.unit === slot.unit);
    return fact ? [{ slot, fact, around: surroundings.get(fact) }] : [];
  });
  const goals = planGoals(
    planned.map(({ fact, around }) => ({ unit: fact, hasRequest: around?.request !== undefined })),
    prefs,
  );
  const chunks = planned.map(({ slot, fact, around }, index): CodeChunk => ({
    filePath: fact.file,
    unit: fact.unit,
    code: fact.code,
    startLine: fact.startLine,
    endLine: fact.endLine,
    fact,
    questionType: slot.type,
    goal: goals[index],
    concept: conceptOf(fact),
    context: questionContext(fact, around?.units ?? [], around?.request),
  }));
  return { chunks, sawUnits };
}

export type ReviewTarget = {
  code: string;
  filePath: string;
  unit: string;
  startLine?: number;
  endLine?: number;
  /** These are absent when the whole change is one question. It is then a trace. */
  goal?: QuestionGoal;
  concept?: string;
  context?: string;
  fact?: UnitFact;
};

/**
 * The code each question is about.
 * Planned units are asked one at a time, and the code is only that unit.
 * A general check with nothing scored asks about the joined change instead.
 */
export function reviewTargets(
  chunks: readonly CodeChunk[] | undefined,
  whole: { code: string; filePath: string },
): ReviewTarget[] {
  if (chunks && chunks.length > 0) {
    return chunks.map((chunk) => ({
      code: chunk.code,
      filePath: chunk.filePath,
      unit: chunk.unit,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      goal: chunk.goal,
      concept: chunk.concept,
      context: chunk.context,
      fact: chunk.fact,
    }));
  }
  const code = whole.code.trim();
  if (!code) {
    return [];
  }
  return [{
    code: whole.code.slice(0, 8000),
    filePath: whole.filePath,
    unit: whole.filePath,
  }];
}

/** What to ask about a target: its goal, and the formats this student may get for it. */
export function questionFocus(target: ReviewTarget, prefs: LearnerPreferences): {
  allowedKinds: QuestionKind[];
  goal?: QuestionGoal;
  concept?: string;
  questionContext?: string;
} {
  return {
    allowedKinds: allowedKindsFor(target.goal ?? "trace", prefs, { unit: target.fact }),
    goal: target.goal,
    concept: target.concept,
    questionContext: target.context,
  };
}

/** The model kind that asks for the type the plan selected. */
export function modelKindFor(type: QuestionType): QuestionKind {
  if (type === "multiple_choice") {
    return "multiple-choice";
  }
  if (type === "ordering") {
    return "ordering";
  }
  if (type === "change") {
    return "debug";
  }
  return "free-text";
}

function joinSnippet(left: string, right: string): string {
  const merged = [left.trim(), right.trim()].filter((part) => part.length > 0).join("\n\n");
  return merged.slice(0, 8000);
}
