import type { GoalProgress, QuestionGoal, QuestionKind } from "../types";
import { DEFAULT_BKT } from "../memory/bkt";
import { conceptOf, hasSteps, normalizeStrictness, planPreset, type LearnerPreferences } from "./chunkPolicy";
import type { CheckPreset, UnitFact } from "./types";

/**
 * What a question tests, separate from its format (kind) and its subject (concept).
 * Mastery decides which goals are open to a student. What they have already shown decides which is next.
 */

/** Ties go to the earlier goal. */
export const QUESTION_GOALS: readonly QuestionGoal[] = [
  "trace",
  "purpose",
  "failure",
  "complexity",
  "change",
  "tradeoff",
];

const PRESET_KINDS: Record<CheckPreset, readonly QuestionKind[]> = {
  quick: ["multiple-choice", "ordering"],
  standard: ["multiple-choice", "ordering", "free-text"],
  deep: ["multiple-choice", "ordering", "free-text", "debug"],
};

const GOAL_KINDS: Record<QuestionGoal, readonly QuestionKind[]> = {
  trace: ["multiple-choice", "ordering", "free-text", "debug"],
  purpose: ["multiple-choice", "free-text"],
  failure: ["multiple-choice", "free-text"],
  complexity: ["multiple-choice", "free-text"],
  change: ["multiple-choice", "free-text", "debug"],
  tradeoff: ["free-text"],
};

/** Mastery of the concept at which each goal opens. */
const OPENS_AT: Record<QuestionGoal, number> = {
  trace: 0,
  purpose: 0,
  failure: 0.4,
  complexity: 0.4,
  change: 0.4,
  tradeoff: 0.7,
};
const DEEP_TRADEOFF_AT = 0.4;

const CHANGE_VALUE = 2;
const TRADEOFF_VALUE = 4;
/** Planner score at which a strict Deep check plants a bug instead of asking for an explanation. */
const DEBUG_VALUE = 8;

/**
 * Goals with more than one good answer, which are harder to grade fairly.
 * Missing one leads to a tracing question instead of failing the check.
 * A debug question is graded by running its cases, so it is never open.
 */
export function isOpenGoal(goal: QuestionGoal | undefined, kind?: QuestionKind): boolean {
  if (goal === "purpose" || goal === "tradeoff") {
    return true;
  }
  return goal === "change" && (kind === undefined || kind === "free-text");
}

export type KindOptions = {
  unit?: UnitFact;
  /** False where a bug must not be planted, such as a review of the student's own file. */
  debug?: boolean;
};

/** Formats this student may get for a goal. Empty when the preset or strictness rules the goal out. */
export function allowedKindsFor(goal: QuestionGoal, prefs: LearnerPreferences, options: KindOptions = {}): QuestionKind[] {
  const { unit } = options;
  const kinds = PRESET_KINDS[planPreset(prefs)].filter(
    (kind) =>
      GOAL_KINDS[goal].includes(kind)
      && (kind !== "debug" || options.debug !== false)
      && (kind !== "ordering" || unit === undefined || hasSteps(unit)),
  );
  const strictness = normalizeStrictness(prefs.strictness);
  if (strictness === "lenient") {
    return kinds.filter((kind) => kind === "multiple-choice");
  }
  if (strictness === "strict") {
    // Without a unit there is nothing to show that the code has steps, or is worth a planted bug.
    const deepest = (["debug", "free-text", "ordering", "multiple-choice"] as const).find(
      (kind) => kinds.includes(kind)
        && (kind !== "ordering" || unit !== undefined)
        && (kind !== "debug" || (unit?.formulaValue ?? 0) >= DEBUG_VALUE),
    );
    return deepest ? [deepest] : [];
  }
  return kinds;
}

/** One format to fall back on when the model's own choice did not work out. */
export function fallbackKind(kinds: readonly QuestionKind[]): QuestionKind {
  return kinds.includes("free-text") || kinds.includes("debug") ? "free-text" : "multiple-choice";
}

function progressOf(concept: string, prefs: LearnerPreferences): GoalProgress {
  return prefs.goalsByConcept?.[concept] ?? {};
}

/**
 * Mastery follows the tags the model chose, which may not include the function's own concept.
 * A passed trace still counts for something, so the student is not held at the first goals.
 */
function levelOf(concept: string, prefs: LearnerPreferences): number {
  const known = prefs.masteryByConcept?.[concept];
  if (typeof known === "number" && Number.isFinite(known)) {
    return known;
  }
  return (progressOf(concept, prefs).trace?.passes ?? 0) > 0 ? OPENS_AT.failure : DEFAULT_BKT.prior;
}

function fits(goal: QuestionGoal, unit: UnitFact, hasRequest: boolean): boolean {
  switch (goal) {
    case "trace":
      return true;
    case "purpose":
      return unit.callers.length > 0 || unit.calls.length > 0 || hasRequest;
    case "failure":
      return unit.branches > 0 || unit.calls.length > 0 || unit.riskTags.length > 0;
    case "complexity":
      return unit.loops > 0 || unit.recursive;
    case "change":
      return unit.formulaValue >= CHANGE_VALUE;
    case "tradeoff":
      return unit.formulaValue >= TRADEOFF_VALUE;
  }
}

export type GoalOptions = KindOptions & {
  /** The student's request to the coding agent is part of the question's context. */
  hasRequest?: boolean;
};

export function eligibleGoals(unit: UnitFact, prefs: LearnerPreferences, options: GoalOptions = {}): QuestionGoal[] {
  const concept = conceptOf(unit);
  const level = levelOf(concept, prefs);
  const deep = planPreset(prefs) === "deep";
  return QUESTION_GOALS.filter((goal) => {
    const opensAt = goal === "tradeoff" && deep ? DEEP_TRADEOFF_AT : OPENS_AT[goal];
    return level >= opensAt
      && fits(goal, unit, options.hasRequest === true)
      && (goal !== "tradeoff" || (progressOf(concept, prefs).trace?.passes ?? 0) > 0)
      && allowedKindsFor(goal, prefs, { ...options, unit }).length > 0;
  });
}

/** Never passed first, then least tried, then longest ago. */
function byNeed(goals: readonly QuestionGoal[], progress: GoalProgress): QuestionGoal[] {
  return [...goals].sort((a, b) => {
    const left = progress[a];
    const right = progress[b];
    return Number((left?.passes ?? 0) > 0) - Number((right?.passes ?? 0) > 0)
      || (left?.attempts ?? 0) - (right?.attempts ?? 0)
      || (left?.lastSeen ?? 0) - (right?.lastSeen ?? 0)
      || QUESTION_GOALS.indexOf(a) - QUESTION_GOALS.indexOf(b);
  });
}

function pick(
  unit: UnitFact,
  prefs: LearnerPreferences,
  used: readonly QuestionGoal[],
  openAllowed: boolean,
  options: GoalOptions,
): QuestionGoal {
  const usable = eligibleGoals(unit, prefs, options).filter(
    (goal) => (openAllowed || !isOpenGoal(goal)) && (goal !== "tradeoff" || !used.includes("tradeoff")),
  );
  const ranked = byNeed(usable, progressOf(conceptOf(unit), prefs));
  return ranked.find((goal) => !used.includes(goal)) ?? ranked[0] ?? "trace";
}

/**
 * One goal per planned unit, in order.
 * With two or more questions, at least half have a single checkable answer, and at most one is a tradeoff.
 */
export function planGoals(
  units: readonly { unit: UnitFact; hasRequest?: boolean }[],
  prefs: LearnerPreferences,
): QuestionGoal[] {
  const openLimit = units.length < 2 ? 1 : Math.floor(units.length / 2);
  const goals: QuestionGoal[] = [];
  for (const { unit, hasRequest } of units) {
    const open = goals.filter((goal) => isOpenGoal(goal)).length;
    goals.push(pick(unit, prefs, goals, open < openLimit, { hasRequest }));
  }
  return goals;
}

/**
 * The next goal in a spaced review of one function.
 * An open question is always followed by a trace. The next question is written while the current one
 * is still on screen, so this makes it the right follow-up whether or not the answer was good.
 */
export function nextReviewGoal(
  unit: UnitFact,
  prefs: LearnerPreferences,
  asked: readonly QuestionGoal[],
): QuestionGoal {
  const last = asked.at(-1);
  if (last && isOpenGoal(last)) {
    return "trace";
  }
  const open = asked.filter((goal) => isOpenGoal(goal)).length;
  const openAllowed = asked.length === 0 || (open + 1) * 2 <= asked.length + 1;
  return pick(unit, prefs, asked, openAllowed, { debug: false });
}
