import * as vscode from "vscode";
import { getGoalProgress, getMastery, getProfile } from "./memory/remember";
import { effectiveStrictness, hasFeature } from "./license/entitlement";
import type { LearnerPreferences } from "./sizing/chunkPolicy";
import type { CheckPreset } from "./sizing/types";

function readPreset(): CheckPreset {
  const value = vscode.workspace.getConfiguration("comprehensionGuard").get<string>("checkPreset", "standard");
  if (value === "quick" || value === "standard" || value === "deep") {
    return value;
  }
  return "standard";
}

export async function saveCheckPreset(preset: CheckPreset): Promise<void> {
  await vscode.workspace
    .getConfiguration("comprehensionGuard")
    .update("checkPreset", preset, vscode.ConfigurationTarget.Global);
}

/** The same preset, strictness, and mastery the agent check uses. */
export function readLearnerPreferences(context: vscode.ExtensionContext | undefined): LearnerPreferences {
  const config = vscode.workspace.getConfiguration("comprehensionGuard");
  const profile = context ? getProfile(context) : {};
  const settingLanguage = (config.get<string>("preferredLanguage", "") ?? "").trim();
  const settingStrict = (config.get<string>("strictness", "") ?? "").trim();
  const masteryByConcept: Record<string, number> = {};
  if (context) {
    for (const row of getMastery(context)) {
      if (row.concept) {
        masteryByConcept[row.concept] = row.mastery;
      }
    }
  }
  return {
    preset: readPreset(),
    preferredLanguage: settingLanguage || profile.preferredLanguage,
    strictness: effectiveStrictness(profile.strictness || settingStrict || "standard", hasFeature("strictness")),
    examDate: profile.examDate,
    interviewDate: profile.interviewDate,
    masteryByConcept,
    goalsByConcept: context ? getGoalProgress(context) : {},
  };
}
