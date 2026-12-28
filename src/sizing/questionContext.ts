import type { UnitFact } from "./types";

/**
 * What surrounds a function: who calls it, what it calls, and what the student asked for.
 * The question writer and the grader both get this text, so neither relies on something the other cannot see.
 */

const MAX_CONTEXT = 1500;
const MAX_REQUEST = 600;
const MAX_CALL_SITE = 400;
const MAX_NEIGHBORS = 5;
const LINES_AROUND_CALL = 2;

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The lines around the first call to `name`. */
function callSite(code: string, name: string): string {
  const lines = code.split(/\r?\n/);
  const call = new RegExp("(^|[^\\w$])" + escaped(name) + "\\s*\\(");
  // The first line is the caller's own signature.
  const index = lines.findIndex((line, at) => at > 0 && call.test(line));
  if (index < 0) {
    return "";
  }
  return lines
    .slice(Math.max(1, index - LINES_AROUND_CALL), index + LINES_AROUND_CALL + 1)
    .join("\n")
    .slice(0, MAX_CALL_SITE);
}

function signatures(units: readonly UnitFact[]): string {
  return units.slice(0, MAX_NEIGHBORS).map((unit) => "- " + (unit.signature.trim() || unit.unit)).join("\n");
}

/** `units` is every unit in the same file. Returns "" when there is nothing useful to add. */
export function questionContext(fact: UnitFact, units: readonly UnitFact[], request?: string): string {
  const others = units.filter((unit) => unit !== fact && unit.unit !== fact.unit);
  // A class contains its methods, so it is not a separate caller.
  const callers = others.filter((unit) => unit.kind !== "class" && fact.callers.includes(unit.unit));
  const callees = others.filter((unit) => fact.calls.includes(unit.unit));
  const parts: string[] = [];
  // The request comes first, so a long list of neighbors cannot push it out.
  const asked = request?.trim();
  if (asked) {
    parts.push("What the student asked the coding agent for:\n" + asked.slice(0, MAX_REQUEST));
  }
  if (callers.length > 0) {
    parts.push("Called by:\n" + signatures(callers));
    const site = callSite(callers[0].code, fact.unit);
    if (site.trim()) {
      parts.push("Call site in " + callers[0].unit + ":\n" + site);
    }
  }
  if (callees.length > 0) {
    parts.push("Calls:\n" + signatures(callees));
  }
  return parts.join("\n\n").slice(0, MAX_CONTEXT);
}
