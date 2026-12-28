export type Criterion = {
  id: string;
  text: string;
  /** Shown on a miss. Points at the code without stating the outcome. */
  hint?: string;
  critical: boolean;
  optional?: boolean;
  negative?: boolean;
  /** Open questions only: examples of good answers. Other answers can be right too. */
  accept?: string[];
};
/** What a question tests. Its format is the kind, and its subject is the concept. */
export type QuestionGoal = "trace" | "purpose" | "failure" | "complexity" | "change" | "tradeoff";
/** Which goals a student has tried and passed on one concept. */
export type GoalProgress = Partial<Record<QuestionGoal, { attempts: number; passes: number; lastSeen: number }>>;
/** One call written when a debug question is generated. Grading reuses it and does not ask the model for new tests. */
export type DebugCase = {
  id: string;
  /** Identifier of the function to call. */
  fn: string;
  args: unknown[];
  expected: unknown;
  /** Shown on a miss. Points at the code and does not state the expected return. */
  explanation: string;
};

export type GeneratedQuestion = {
  kind: QuestionKind;
  question: string;
  referenceAnswer: string;   // hidden from the student
  criteria: Criterion[];     // free-text only; 2-6 atomic binary items
  options?: string[];        // MCQ only
  correctIndex?: number;     // MCQ only
  items?: string[];          // ordering, shown shuffled
  correctOrder?: number[];   // ordering, indexes into items
  buggyCode?: string;        // debug: planted in the editor
  debugCases?: DebugCase[];  // debug: cases fixed at generation time
  conceptTags: string[];
  flagged?: boolean;
  /** Absent means "trace". */
  goal?: QuestionGoal;
  /** The function's own concept. Goal progress is kept under it as well as the model's tags. */
  concept?: string;
  /** Surrounding code the question may rely on. The grader sees the same text. */
  context?: string;
};
export type CriterionVerdict = { id: string; verdict: "pass" | "fail" | "n/a"; evidence: string };
export type JudgeResult =
  | { kind: "decided"; verdicts: CriterionVerdict[]; misconception?: string; feedback?: string }
  | { kind: "no_decision"; reason: string };
export type Provider =
  | "openai"
  | "anthropic"
  | "gemini"
  | "ollama"
  | "claude-cli"
  | "cursor-cli"
  | "codex-cli"
  | "gemini-cli"
  | "copilot-cli";
export type GradingMode = "free-text" | "multiple-choice";
export type GuardMode = "auto" | "learn" | "walkthrough";
export type QuestionKind = "free-text" | "multiple-choice" | "ordering" | "debug";
/** Bypass is stored but excluded from the pass rate. Disputed counts as correct. */
export type AttemptOutcome = "pass" | "fail" | "bypass" | "disputed" | "explained" | "ungraded";
export type AttemptSource = "paste" | "inline" | "agent" | "recall" | "walkthrough";
export type AttemptRecord = {
  timestamp: number;
  language: string;
  charCount: number;
  mode: GradingMode;
  conceptTags: string[];
  goal?: QuestionGoal;
  /** The function's own concept, as the planner saw it. */
  concept?: string;
  /** Specific idea under the concept, such as a function signature. Shown in History. */
  topic?: string;
  /** The function this check was about. Recall is scheduled on this, and only on this. */
  target?: ReviewTarget;
  criterionResults?: { id: string; verdict: "pass" | "fail" | "n/a" }[];
  passed: boolean;
  outcome?: AttemptOutcome;
  followups: number;
  judgeConfigId: string;
  appealed?: boolean;
  /** 0 to 1 evidence the student understood the concept, after judge-bias discount. */
  score?: number;
  source?: AttemptSource;
  filePath?: string;
  misconceptions?: string[];
};
export type ConceptMastery = {
  concept: string;
  mastery: number;
  elo: number;
  attempts: number;
  lastSeen: number;
};
/** One function in one project. It says where the code is and never holds the code itself. */
export type ReviewTarget = {
  /** Hash of the project, file, enclosing class, and name. */
  cardId: string;
  /** Workspace folder URI. It stays on this computer; the dashboard gets a hash. */
  projectUri: string;
  projectName: string;
  /** Relative to the project, with forward slashes. */
  filePath: string;
  unit: string;
  owner?: string;
  signature: string;
  fingerprint: string;
  /** Planner score at neutral mastery. Sets how many questions a review starts with. */
  value: number;
  concept: string;
};
export type RecallCard = {
  /** Parent concept. Mastery stays on this broad tag. */
  concept: string;
  /** Display label, such as Camera.read. */
  topic?: string;
  /** Absent on cards saved before reviews were tied to a function. Those are not offered. */
  target?: ReviewTarget;
  /** The function could not be found at the last review. The next check on it brings the card back. */
  retired?: boolean;
  ease: number;
  intervalDays: number;
  repetitions: number;
  dueAt: number;
  stability: number;
  difficulty: number;
  lastReview: number;
};
export type ProfileFacts = {
  examDate?: string;
  interviewDate?: string;
  preferredLanguage?: string;
  strictness?: string;
};
export type FileKnowledge = {
  path: string;
  concepts: string[];
  /** Display label from the planned unit, not a mastery concept. */
  topic?: string;
  passed: boolean;
  aiWritten: boolean;
  core?: boolean;
  complexity?: number;
  centrality?: number;
  updatedAt: number;
};
export type MisgradeReport = {
  timestamp: number;
  language: string;
  question: string;
  studentAnswer: string;
  feedback: string;
  snippetPreview: string;
  conceptTags: string[];
  judgeConfigId: string;
};
