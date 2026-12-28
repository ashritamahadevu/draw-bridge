import type { UnitFact } from "./types";

/** Tags used by Bayesian mastery and the review log. */
export const CANONICAL_CONCEPTS = [
  "control-flow",
  "data-structures",
  "mutation-aliasing",
  "async-concurrency",
  "error-handling",
  "complexity",
  "api-semantics",
  "types",
  "recursion",
  "io",
] as const;

export type CanonicalConcept = (typeof CANONICAL_CONCEPTS)[number];

/** Drops tags outside the list. An invented tag would become a concept of its own in the student's mastery. */
export function canonicalTags(tags: readonly unknown[]): CanonicalConcept[] {
  const named = tags.map((tag) => (typeof tag === "string" ? tag.trim().toLowerCase() : ""));
  return CANONICAL_CONCEPTS.filter((concept) => named.includes(concept)).sort(
    (a, b) => named.indexOf(a) - named.indexOf(b),
  );
}

export function canonicalConcept(
  unit: Pick<UnitFact, "riskTags" | "branches" | "loops" | "recursive" | "calls" | "stateChanges">,
): CanonicalConcept {
  if (unit.recursive || unit.riskTags.includes("recursion")) {
    return "recursion";
  }
  if (unit.riskTags.includes("async")) {
    return "async-concurrency";
  }
  if (unit.riskTags.includes("memory") || unit.stateChanges > 2) {
    return "mutation-aliasing";
  }
  if (unit.riskTags.includes("sql") || unit.riskTags.includes("auth") || unit.calls.length >= 3) {
    return "api-semantics";
  }
  if (unit.branches > 0 || unit.loops > 0) {
    return "control-flow";
  }
  return "control-flow";
}
