import type { RecallCard } from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_EASE = 1.3;

export function newCard(concept: string, now: number, topic?: string): RecallCard {
  return {
    concept,
    topic,
    ease: 2.5,
    intervalDays: 0,
    repetitions: 0,
    dueAt: now,
    stability: 1,
    difficulty: 5,
    lastReview: 0,
  };
}

/** SM-2. A score below 0.4 is a miss and starts the card over. */
export function reviewCard(card: RecallCard, score: number, now: number): RecallCard {
  const quality = scoreToQuality(score);
  let ease = card.ease;
  let repetitions = card.repetitions;
  let interval = card.intervalDays;

  if (quality < 3) {
    repetitions = 0;
    interval = 1;
  } else {
    if (repetitions === 0) {
      interval = 1;
    } else if (repetitions === 1) {
      interval = 6;
    } else {
      interval = Math.max(1, Math.round(interval * ease));
    }
    repetitions += 1;
    ease = ease + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02));
  }

  ease = Math.max(MIN_EASE, Math.round(ease * 100) / 100);
  const stability = Math.max(1, interval);
  return {
    concept: card.concept,
    topic: card.topic,
    ...(card.target ? { target: card.target } : {}),
    ease,
    intervalDays: interval,
    repetitions,
    dueAt: now + interval * DAY_MS,
    stability,
    difficulty: Math.round((10 - Math.min(ease, 4)) * 10) / 10,
    lastReview: now,
  };
}

/**
 * How a check or review went. The score alone cannot say: an average hides a missed question,
 * and a nearly right answer can score higher than a pass.
 * "slipped" means every miss was put right on a retry. "forgot" means at least one was not.
 */
export type RecallOutcome = "remembered" | "slipped" | "forgot";

/**
 * The only way a card moves after a check or a review.
 * A pass before the card is due is not evidence of remembering, so it changes nothing.
 * Without this, three checks on one function in an afternoon push it out by weeks.
 * A miss never makes the gap longer or moves the due date back, whatever the score.
 */
export function advanceCard(card: RecallCard, outcome: RecallOutcome, score: number, now: number): RecallCard {
  const early = card.lastReview > 0 && now < card.dueAt;
  if (outcome === "remembered") {
    return early && scoreToQuality(score) >= 3 ? card : reviewCard(card, score, now);
  }
  const next = outcome === "forgot" ? reviewCard(card, 0, now) : slipCard(card, score, now);
  return early ? { ...next, dueAt: Math.min(next.dueAt, card.dueAt) } : next;
}

/** Shortens the gap to match the score: half right on a retry means half the wait. */
function slipCard(card: RecallCard, score: number, now: number): RecallCard {
  const interval = Math.max(1, Math.floor(card.intervalDays * Math.min(1, Math.max(0, score))));
  return {
    // Quality 3 lowers the ease as SM-2 does for a hard recall.
    ...reviewCard(card, 0.5, now),
    intervalDays: interval,
    // Below three, so the next review does not drop a question for a clean streak.
    repetitions: Math.min(card.repetitions, 2),
    dueAt: now + interval * DAY_MS,
    stability: interval,
  };
}

export function scoreToQuality(score: number): number {
  if (score >= 0.8) {
    return 5;
  }
  if (score >= 0.6) {
    return 4;
  }
  if (score >= 0.4) {
    return 3;
  }
  if (score >= 0.2) {
    return 2;
  }
  return 1;
}

/** Chance of still remembering a function on the day its review is due. */
export const RECALL_WHEN_DUE = 0.9;

/**
 * Chance the student still recalls the concept. Computed, not stored.
 * Only scores shown to the student use it. The schedule does not, so changing it moves no due date.
 */
export function retrievability(card: Pick<RecallCard, "lastReview" | "stability">, now: number): number {
  if (card.lastReview <= 0) {
    return 0;
  }
  const elapsedDays = Math.max(0, (now - card.lastReview) / DAY_MS);
  const stability = Math.max(card.stability, 0.1);
  return RECALL_WHEN_DUE ** (elapsedDays / stability);
}

export function isDue(card: RecallCard, now: number): boolean {
  return card.dueAt <= now;
}
