import type { QuestionGoal } from "./types";

/** What each goal is called in the quiz and in History. */
export const GOAL_LABELS: Record<QuestionGoal, string> = {
  trace: "Code flow",
  purpose: "Purpose",
  failure: "Failure cases",
  complexity: "Complexity",
  change: "Changing the code",
  tradeoff: "Tradeoffs",
};
