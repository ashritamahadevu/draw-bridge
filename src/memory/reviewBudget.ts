import type { RecallCard } from "../types";
import type { RecallOutcome } from "./scheduler";

/**
 * How many questions one spaced review asks.
 * The size of the function sets the start, its history nudges it, and the answers decide the rest.
 */

export const MIN_QUESTIONS = 1;
export const MAX_QUESTIONS = 4;
/** Planner score at which a function starts with two questions, then three. */
export const TWO_QUESTIONS_AT = 2;
export const THREE_QUESTIONS_AT = 5;
/** Successful reviews in a row before one question is dropped. */
const REMEMBERED_AFTER = 3;

/** One entry per question asked. */
export type ReviewResult = {
  /** The first answer was wrong, even if a retry was right. */
  missed: boolean;
  /** The last graded answer was right. */
  solved: boolean;
  /** 1 when right first time, otherwise the credit earned. Null when the grader could not decide. */
  score: number | null;
  /** More than one good answer, such as a tradeoff. Missing one is weaker evidence of forgetting. */
  open?: boolean;
  /** The student asked for the explanation instead of getting it right. */
  explained?: boolean;
};

/** Credit for missing an open question and then tracing the same function correctly. */
export const STEPPED_DOWN_CREDIT = 0.5;

export function plannedQuestions(value: number, card: Pick<RecallCard, "repetitions" | "lastReview">): number {
  let count = value >= THREE_QUESTIONS_AT ? 3 : value >= TWO_QUESTIONS_AT ? 2 : 1;
  if (card.repetitions >= REMEMBERED_AFTER) {
    count -= 1;
  } else if (card.repetitions === 0 && card.lastReview > 0) {
    count += 1;
  }
  return Math.min(MAX_QUESTIONS, Math.max(MIN_QUESTIONS, count));
}

/** Two misses in a row. More questions would only repeat the news. */
export function isForgotten(results: readonly ReviewResult[]): boolean {
  return results.length >= 2 && results.slice(-2).every((result) => result.missed);
}

/** The first miss adds one follow-up, to tell a slip from a gap. */
export function totalQuestions(planned: number, results: readonly ReviewResult[]): number {
  const extra = results.some((result) => result.missed) ? 1 : 0;
  return Math.min(MAX_QUESTIONS, planned + extra);
}

export function asksAnother(planned: number, results: readonly ReviewResult[]): boolean {
  return !isForgotten(results) && results.length < totalQuestions(planned, results);
}

/** Credit for one question after `tries` graded answers. `partial` is the best score of the wrong ones. */
export function questionCredit(solved: boolean, tries: number, partial: number): number {
  return solved ? Math.max(1 / tries, partial) : partial;
}

/**
 * How the whole review went. Undefined when nothing was graded, so the schedule stays put.
 * The weakest question decides. An average would let one easy answer cancel out a miss.
 */
export function reviewOutcome(results: readonly ReviewResult[]): { outcome: RecallOutcome; score: number } | undefined {
  if (results.every((result) => result.score === null)) {
    return undefined;
  }
  // Reading the explanation earns nothing, so right answers after it do not make the function remembered.
  const graded = results.flatMap((result) =>
    result.score !== null || result.explained ? [{ ...result, score: result.score ?? 0 }] : []);
  // The student could not argue the design, but still knows what the function does.
  const settled = graded.map((result, index) =>
    result.open && !result.solved && graded.slice(index + 1).some((later) => !later.open && later.solved)
      ? { ...result, solved: true, score: STEPPED_DOWN_CREDIT }
      : result);
  const score = Math.min(...settled.map((result) => result.score));
  if (isForgotten(results) || settled.some((result) => !result.solved)) {
    return { outcome: "forgot", score };
  }
  return { outcome: graded.some((result) => result.missed) ? "slipped" : "remembered", score };
}
