import { RECALL_WHEN_DUE, retrievability } from "../memory/scheduler";

/** Goblin rank from docs/goblin-rank.md. Quiet weeks do not move the stored stage. */

export type RankStage = "peasant" | "squire" | "knight" | "wizard" | "king";
export type RankStatName = "iq" | "range" | "recall" | "grit" | "streak" | "total";

export type RankStats = {
  iq: number;
  range: number;
  recall: number;
  grit: number;
  streak: number;
  total: number;
  followups: number;
};

export type RankSnapshot = {
  stage: RankStage;
  week: string;
  missed: RankStatName[];
  stats: RankStats;
};

const stages: RankStage[] = ["peasant", "squire", "knight", "wizard", "king"];
const DAY_MS = 24 * 60 * 60 * 1000;

/** Average mastery where IQ is 0 and 100: about where written answers settle when all are wrong, and when all are right. */
const IQ_ZERO_AT = 0.25;
const IQ_FULL_AT = 0.87;
/** Mastery at which a concept counts toward Range, and how many concepts fill it. */
const RANGE_LINE = 0.75;
const RANGE_CONCEPTS = 8;
/** What one concept adds to Range. */
const RANGE_STEP = 100 / RANGE_CONCEPTS;

const floors: Record<Exclude<RankStage, "peasant">, Partial<Record<RankStatName, number>> & { followups?: number }> = {
  squire: { iq: 35, grit: 50, streak: 20, total: 30 },
  knight: { iq: 55, range: RANGE_STEP * 3, recall: 45, followups: 2, grit: 65, streak: 40, total: 50 },
  wizard: { iq: 70, range: RANGE_STEP * 5, recall: 70, grit: 80, streak: 60, total: 70 },
  king: { iq: 90, range: RANGE_STEP * 7, recall: 85, grit: 90, streak: 80, total: 90 },
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number) => Math.round(value * 10) / 10;

export function weekKey(now: number): string {
  const date = new Date(now);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((utc.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return utc.getUTCFullYear() + "-W" + String(week).padStart(2, "0");
}

type RankReview = { groupId: string; occurredAt: number; outcome: string; source: string; answer?: string };

/** An answer still counts when the grader failed on it, or when the student read the explanation after a miss. */
function isAnswered(review: RankReview): boolean {
  return ["pass", "fail", "disputed"].includes(review.outcome)
    || (["explained", "ungraded"].includes(review.outcome) && Boolean(review.answer?.trim()));
}

export function rankStats(input: {
  mastery: number[];
  recall: { lastReview: number; stability: number; repetitions: number; topic?: string }[];
  reviews: RankReview[];
  now: number;
}): RankStats {
  const mastery = input.mastery.length ? input.mastery.reduce((sum, value) => sum + value, 0) / input.mastery.length : 0.2;
  const iq = round(clamp((mastery - IQ_ZERO_AT) / (IQ_FULL_AT - IQ_ZERO_AT), 0, 1) * 100);
  const range = Math.min(input.mastery.filter((value) => value >= RANGE_LINE).length, RANGE_CONCEPTS) * RANGE_STEP;
  const followups = input.reviews.filter((review) => review.source === "recall").length;
  const topicCards = input.recall.filter((card) => card.topic);
  // A miss sets repetitions back to 0. That function counts as forgotten until it is passed again,
  // or a review missed a minute ago would score as fresh as one passed a minute ago.
  const remembered = topicCards.length === 0 ? 0 : topicCards.reduce((sum, card) =>
    sum + (card.repetitions > 0 ? retrievability(card, input.now) : 0), 0) / topicCards.length;
  const recall = followups < 2 ? 50 : round(clamp(remembered / RECALL_WHEN_DUE, 0, 1) * 100);
  const groups = new Map<string, { at: number; asked: number; answered: number }>();
  for (const review of input.reviews) {
    const current = groups.get(review.groupId) ?? { at: 0, asked: 0, answered: 0 };
    current.at = Math.max(current.at, review.occurredAt);
    current.asked += 1;
    if (isAnswered(review)) current.answered += 1;
    groups.set(review.groupId, current);
  }
  const ordered = [...groups.values()].sort((a, b) => b.at - a.at);
  const recent = ordered.slice(0, 20);
  const grit = recent.length === 0 ? 0 : round(recent.reduce((sum, group) => sum + group.answered / group.asked, 0) / recent.length * 100);
  let streakCount = 0;
  for (const group of ordered) {
    if (group.answered === 0 || streakCount >= 10) break;
    streakCount += 1;
  }
  const streak = round(streakCount / 10 * 100);
  const total = round(iq * 0.3 + recall * 0.25 + range * 0.2 + grit * 0.15 + streak * 0.1);
  return { iq, range, recall, grit, streak, total, followups };
}

export function missedFloors(stage: RankStage, stats: RankStats): RankStatName[] {
  if (stage === "peasant") return [];
  const floor = floors[stage];
  const missed: RankStatName[] = [];
  for (const key of ["iq", "range", "recall", "grit", "streak", "total"] as const) {
    const required = floor[key];
    if (required !== undefined && stats[key] < required) missed.push(key);
  }
  if (floor.followups !== undefined && stats.followups < floor.followups) missed.push("recall");
  return [...new Set(missed)];
}

export function qualifiedStage(stats: RankStats): RankStage {
  let best: RankStage = "peasant";
  for (const stage of stages) {
    if (missedFloors(stage, stats).length === 0) best = stage;
  }
  return best;
}

/** Promote immediately. Demote only when the same floor is missed on two different active weeks. */
export function settleRank(stored: RankSnapshot | null, stats: RankStats, week: string, active: boolean): { stage: RankStage; snapshot: RankSnapshot | null } {
  if (!active) {
    return { stage: stored?.stage ?? qualifiedStage(stats), snapshot: null };
  }
  const qualified = qualifiedStage(stats);
  if (!stored || stages.indexOf(qualified) >= stages.indexOf(stored.stage)) {
    return { stage: qualified, snapshot: { stage: qualified, week, missed: [], stats } };
  }
  const missed = missedFloors(stored.stage, stats);
  const repeated = stored.week !== week && missed.some((floor) => stored.missed.includes(floor));
  if (repeated) return { stage: qualified, snapshot: { stage: qualified, week, missed: [], stats } };
  return { stage: stored.stage, snapshot: { stage: stored.stage, week, missed, stats } };
}
