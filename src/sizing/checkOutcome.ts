import type { PauseWire } from "./pauseSession";

/**
 * What a finished check did with the agent's code.
 *
 * The pause gate decides from this value. The note is only text for the agent,
 * so rewording it can never change whether the next edit is allowed.
 *
 * Kept code has no note, even if some answers were wrong. An agent that is told
 * which parts were missed explains them, and it has nothing to do about them.
 */
export type CheckResult = "reverted" | "kept";

export type CheckOutcome = {
  /** Undefined when no finished check is waiting to be reported. */
  result: CheckResult | undefined;
  note: string;
};

const GUIDANCE =
  "Finish the whole change. Comprehension Guard checks it after you stop writing, not between files.";

/**
 * Sends the guidance on an agent session's first approved edit, then again on
 * its first one after each check. Every copy stays in the agent's context, so
 * repeating it on each edit would only cost tokens.
 */
export class GuidanceReminder {
  private readonly reminded = new Set<string>();

  /** Returns the guidance if this session is due for it, and marks it as sent. */
  next(sessionId: string): string {
    if (this.reminded.has(sessionId)) {
      return "";
    }
    this.reminded.add(sessionId);
    return GUIDANCE;
  }

  /** Makes every session due again. */
  checkFinished(): void {
    this.reminded.clear();
  }
}

/** Outcomes the agent has not been told about yet. */
export class CheckOutcomes {
  private result: CheckResult | undefined;
  private notes: string[] = [];

  record(result: CheckResult, note = ""): void {
    // Two checks can finish during one pause. A later pass must not hide that code was removed.
    if (this.result !== "reverted") {
      this.result = result;
    }
    if (note && !this.notes.includes(note)) {
      this.notes.push(note);
    }
  }

  /** Returns what is waiting and clears it. */
  take(): CheckOutcome {
    const outcome = { result: this.result, note: this.notes.join(" ") };
    this.result = undefined;
    this.notes = [];
    return outcome;
  }
}

/**
 * Only removed code blocks the edit that was waiting, because the agent wrote
 * that edit before it knew the earlier code was gone.
 *
 * `guidance` is called only when there is no note to send, so a reminder that
 * gives way to a note is still due on the next edit.
 */
export function pauseDecision(waited: boolean, outcome: CheckOutcome, guidance: () => string): PauseWire {
  if (waited && outcome.result === "reverted") {
    return {
      allow: false,
      reason: "failed",
      userMessage: "Comprehension Guard removed the last generated code because the check did not pass.",
      agentMessage: outcome.note,
    };
  }
  return {
    allow: true,
    reason: "continue",
    userMessage: "",
    agentMessage: outcome.note || guidance(),
  };
}
