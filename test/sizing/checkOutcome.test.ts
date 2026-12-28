import assert from "node:assert/strict";
import test from "node:test";
import { CheckOutcomes, GuidanceReminder, pauseDecision } from "../../src/sizing/checkOutcome";

const noGuidance = (): string => "";

test("removed code blocks the edit that was waiting", () => {
  const outcomes = new CheckOutcomes();
  outcomes.record("reverted", "The code was removed.");
  const decision = pauseDecision(true, outcomes.take(), noGuidance);
  assert.equal(decision.allow, false);
  assert.equal(decision.agentMessage, "The code was removed.");
});

test("kept code lets the waiting edit through with only the usual reminder", () => {
  const outcomes = new CheckOutcomes();
  outcomes.record("kept");
  const decision = pauseDecision(true, outcomes.take(), () => "Finish the whole change.");
  assert.equal(decision.allow, true);
  assert.equal(decision.userMessage, "");
  assert.equal(decision.agentMessage, "Finish the whole change.");
});

test("the note's wording never changes the decision", () => {
  for (const note of ["", "removed", "kept", "failed", "anything else"]) {
    assert.equal(pauseDecision(true, { result: "reverted", note }, noGuidance).allow, false);
    assert.equal(pauseDecision(true, { result: "kept", note }, noGuidance).allow, true);
    assert.equal(pauseDecision(true, { result: undefined, note }, noGuidance).allow, true);
  }
});

test("an edit that did not wait is allowed and told about the removal", () => {
  const decision = pauseDecision(false, { result: "reverted", note: "The code was removed." }, noGuidance);
  assert.equal(decision.allow, true);
  assert.equal(decision.agentMessage, "The code was removed.");
});

test("a later pass does not hide an earlier removal", () => {
  const outcomes = new CheckOutcomes();
  outcomes.record("reverted", "First removed.");
  outcomes.record("kept", "Second kept.");
  const decision = pauseDecision(true, outcomes.take(), noGuidance);
  assert.equal(decision.allow, false);
  assert.equal(decision.agentMessage, "First removed. Second kept.");
});

test("an outcome is reported once", () => {
  const outcomes = new CheckOutcomes();
  outcomes.record("reverted", "The code was removed.");
  outcomes.take();
  assert.deepEqual(outcomes.take(), { result: undefined, note: "" });
});

test("a session is reminded once, then again after a check finishes", () => {
  const reminder = new GuidanceReminder();
  assert.match(reminder.next("a"), /Finish the whole change/);
  assert.equal(reminder.next("a"), "");
  assert.equal(reminder.next("a"), "");
  reminder.checkFinished();
  assert.match(reminder.next("a"), /Finish the whole change/);
  assert.equal(reminder.next("a"), "");
});

test("each agent session gets its own reminder", () => {
  const reminder = new GuidanceReminder();
  reminder.next("a");
  assert.match(reminder.next("b"), /Finish the whole change/);
});

test("a check's note goes first and the reminder follows on the next approved edit", () => {
  for (const result of ["reverted", "kept"] as const) {
    const outcomes = new CheckOutcomes();
    const reminder = new GuidanceReminder();
    const guidance = (): string => reminder.next("a");
    outcomes.record(result, "A note.");
    assert.equal(pauseDecision(true, outcomes.take(), guidance).agentMessage, "A note.");
    assert.match(pauseDecision(false, outcomes.take(), guidance).agentMessage, /Finish the whole change/);
    assert.equal(pauseDecision(false, outcomes.take(), guidance).agentMessage, "");
  }
});
