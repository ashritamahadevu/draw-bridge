import {
  isDashboardEvent,
  isFileEdgesEvent,
  isFileEvent,
  isMasteryEvent,
  isPrepSetEvent,
  isProfileEvent,
  isRecallEvent,
  isCommitEvent,
  isReviewEvent,
  isSettingsEvent,
  type CommitCoverage,
  type CommitEvent,
  type DashboardEvent,
  type RecallEvent,
  type ReviewEvent,
} from "../../src/dashboard/protocol";
import type { HomeSummary, ProjectSummary, WeakPoint } from "../../src/dashboard/views";
import { fileUnderstanding } from "../../src/memory/understanding";
import { CANONICAL_CONCEPTS } from "../../src/sizing/concepts";
import { settleRank, weekKey, rankStats, type RankSnapshot, type RankStage } from "../../src/dashboard/rank";
import type { ConceptMastery, FileKnowledge } from "../../src/types";
import { AsyncLocalStorage } from "node:async_hooks";

/** Docs, lockfiles, and generated paths stay listed but do not decide commit coverage. */
function decidesCoverage(file: string): boolean {
  const normed = file.replace(/\\/g, "/");
  if (
    normed === ".git" || normed.startsWith(".git/") || normed.includes("/.git/")
    || normed === "node_modules" || normed.startsWith("node_modules/") || normed.includes("/node_modules/")
    || normed === "dist" || normed.startsWith("dist/") || normed.includes("/dist/")
    || normed === "out" || normed.startsWith("out/") || normed.includes("/out/")
  ) return false;
  const base = normed.slice(normed.lastIndexOf("/") + 1).toLowerCase();
  if (base === "package-lock.json" || base === "yarn.lock" || base === "pnpm-lock.yaml") return false;
  return /\.(c|cc|cpp|cs|go|h|hpp|java|js|jsx|kt|mjs|cjs|php|py|rb|rs|swift|ts|tsx)$/i.test(base);
}

// node:sqlite is deliberately confined to the desktop backend (Node >=22.13).
interface Statement { run(...args: (string | number | null)[]): unknown; all(...args: (string | number | null)[]): Record<string, unknown>[]; get(...args: (string | number | null)[]): Record<string, unknown> | undefined }
interface Database { exec(sql: string): void; prepare(sql: string): Statement; close(): void }
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (file: string) => Database };
const demoView = new AsyncLocalStorage<boolean>();

/** A request sees simulated data only when the caller explicitly opts in. */
export function withDemoView<T>(enabled: boolean, action: () => T): T {
  return demoView.run(enabled, action);
}

export class DashboardDatabase {
  private db: Database;
  /** Goes up with every saved event, so the app can tell that a screen is out of date. Starts from the clock, so a restart reads as a change. */
  revision = Date.now();
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS review_events (
        event_id TEXT PRIMARY KEY, occurred_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL, event_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS review_time ON review_events(occurred_at);
      CREATE TABLE IF NOT EXISTS concept_mastery (
        installation_id TEXT NOT NULL, concept TEXT NOT NULL,
        last_seen INTEGER NOT NULL, event_json TEXT NOT NULL,
        PRIMARY KEY (installation_id, concept));
      CREATE TABLE IF NOT EXISTS recall_cards (
        installation_id TEXT NOT NULL, card_id TEXT NOT NULL, concept TEXT NOT NULL,
        due_at INTEGER NOT NULL, last_review INTEGER NOT NULL, event_json TEXT NOT NULL,
        PRIMARY KEY (installation_id, card_id));
      CREATE TABLE IF NOT EXISTS file_knowledge (
        installation_id TEXT NOT NULL, project_id TEXT NOT NULL, path TEXT NOT NULL,
        updated_at INTEGER NOT NULL, event_json TEXT NOT NULL,
        PRIMARY KEY (installation_id, project_id, path));
      CREATE TABLE IF NOT EXISTS file_edges (
        installation_id TEXT NOT NULL, project_id TEXT NOT NULL, from_path TEXT NOT NULL,
        to_path TEXT NOT NULL, kind TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (installation_id, project_id, from_path, to_path, kind));
      CREATE TABLE IF NOT EXISTS profiles (
        installation_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, event_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS prep_sets (
        event_id TEXT PRIMARY KEY, occurred_at INTEGER NOT NULL, event_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (
        installation_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, event_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rank_state (
        id TEXT PRIMARY KEY, stage TEXT NOT NULL, week TEXT NOT NULL,
        missed_json TEXT NOT NULL, stats_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS demo_active (id INTEGER PRIMARY KEY CHECK (id=1), name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS interviews (
        id TEXT PRIMARY KEY, installation_id TEXT NOT NULL, project_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, status TEXT NOT NULL, session_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS commit_events (
        project_id TEXT NOT NULL, commit_sha TEXT NOT NULL, installation_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL, event_json TEXT NOT NULL,
        PRIMARY KEY (project_id, commit_sha));
      PRAGMA user_version=6;`);
    this.migrateProjectFiles();
    this.migrateRecallCards();
  }

  /** Cards were keyed by concept, so two functions on one concept overwrote each other. */
  private migrateRecallCards(): void {
    const columns = this.db.prepare("PRAGMA table_info(recall_cards)").all().map((row) => String(row.name));
    if (columns.includes("card_id")) return;
    this.db.exec(`BEGIN;
      CREATE TABLE recall_cards_v2 (
        installation_id TEXT NOT NULL, card_id TEXT NOT NULL, concept TEXT NOT NULL,
        due_at INTEGER NOT NULL, last_review INTEGER NOT NULL, event_json TEXT NOT NULL,
        PRIMARY KEY (installation_id, card_id));
      INSERT INTO recall_cards_v2 (installation_id, card_id, concept, due_at, last_review, event_json)
        SELECT installation_id, COALESCE(json_extract(event_json, '$.cardId'), 'concept:' || concept), concept, due_at, last_review, event_json FROM recall_cards;
      DROP TABLE recall_cards;
      ALTER TABLE recall_cards_v2 RENAME TO recall_cards;
      COMMIT;`);
  }

  private migrateProjectFiles(): void {
    const fileCols = this.db.prepare("PRAGMA table_info(file_knowledge)").all().map((row) => String(row.name));
    if (!fileCols.includes("project_id")) {
      this.db.exec(`CREATE TABLE file_knowledge_v2 (
          installation_id TEXT NOT NULL, project_id TEXT NOT NULL, path TEXT NOT NULL,
          updated_at INTEGER NOT NULL, event_json TEXT NOT NULL,
          PRIMARY KEY (installation_id, project_id, path));
        INSERT INTO file_knowledge_v2 (installation_id, project_id, path, updated_at, event_json)
          SELECT installation_id, COALESCE(json_extract(event_json, '$.project.id'), ''), path, updated_at, event_json
          FROM file_knowledge;
        DROP TABLE file_knowledge;
        ALTER TABLE file_knowledge_v2 RENAME TO file_knowledge;`);
    }
    const edgeCols = this.db.prepare("PRAGMA table_info(file_edges)").all().map((row) => String(row.name));
    if (!edgeCols.includes("project_id")) {
      this.db.exec(`CREATE TABLE file_edges_v2 (
          installation_id TEXT NOT NULL, project_id TEXT NOT NULL, from_path TEXT NOT NULL,
          to_path TEXT NOT NULL, kind TEXT NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (installation_id, project_id, from_path, to_path, kind));
        INSERT INTO file_edges_v2 (installation_id, project_id, from_path, to_path, kind, updated_at)
          SELECT installation_id, '', from_path, to_path, kind, updated_at FROM file_edges;
        DROP TABLE file_edges;
        ALTER TABLE file_edges_v2 RENAME TO file_edges;`);
    }
  }

  insert(event: DashboardEvent): void {
    if (!isDashboardEvent(event)) throw new Error("Invalid event");
    if (isReviewEvent(event)) this.insertReview(event);
    else if (isCommitEvent(event)) this.insertCommit(event);
    else if (isMasteryEvent(event)) this.upsertLatest("concept_mastery", "last_seen", event.lastSeen, event.installationId, event.concept, event);
    else if (isRecallEvent(event)) this.upsertRecall(event);
    else if (isFileEvent(event)) this.upsertFile(event);
    else if (isFileEdgesEvent(event)) this.replaceEdges(event);
    else if (isProfileEvent(event)) this.upsertProfile(event);
    else if (isPrepSetEvent(event)) this.insertPrep(event);
    else if (isSettingsEvent(event)) this.upsertSettings(event);
    else throw new Error("Invalid event");
    this.revision++;
  }

  private insertReview(event: ReviewEvent): void {
    const old = this.db.prepare("SELECT event_json FROM review_events WHERE event_id=?").get(event.eventId);
    if (old && old.event_json !== JSON.stringify(event)) throw new Error("Event ID already has different data");
    this.db.prepare("INSERT OR IGNORE INTO review_events VALUES (?, ?, ?, ?)")
      .run(event.eventId, event.occurredAt, Date.now(), JSON.stringify(event));
  }

  private insertCommit(event: CommitEvent): void {
    const old = this.db.prepare("SELECT event_json FROM commit_events WHERE project_id=? AND commit_sha=?").get(event.project.id, event.commit);
    if (old && old.event_json !== JSON.stringify(event)) throw new Error("Event ID already has different data");
    this.db.prepare("INSERT OR IGNORE INTO commit_events VALUES (?, ?, ?, ?, ?)")
      .run(event.project.id, event.commit, event.installationId, event.occurredAt, JSON.stringify(event));
  }

  private upsertLatest(table: string, stamp: string, incoming: number, installation: string, key: string, event: DashboardEvent): void {
    const column = table === "file_knowledge" ? "path" : "concept";
    const old = this.db.prepare(`SELECT ${stamp} AS stamp FROM ${table} WHERE installation_id=? AND ${column}=?`).get(installation, key);
    if (old && Number(old.stamp) > incoming) return;
    this.db.prepare(`INSERT INTO ${table} (installation_id, ${column}, ${stamp}, event_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(installation_id, ${column}) DO UPDATE SET ${stamp}=excluded.${stamp}, event_json=excluded.event_json`)
      .run(installation, key, incoming, JSON.stringify(event));
  }

  private upsertRecall(event: Extract<DashboardEvent, { type: "recall.updated" }>): void {
    const cardId = event.cardId ?? "concept:" + event.concept;
    const old = this.db.prepare("SELECT last_review AS stamp FROM recall_cards WHERE installation_id=? AND card_id=?").get(event.installationId, cardId);
    if (old && Number(old.stamp) > event.lastReview) return;
    this.db.prepare(`INSERT INTO recall_cards (installation_id, card_id, concept, due_at, last_review, event_json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(installation_id, card_id) DO UPDATE SET concept=excluded.concept, due_at=excluded.due_at, last_review=excluded.last_review, event_json=excluded.event_json`)
      .run(event.installationId, cardId, event.concept, event.dueAt, event.lastReview, JSON.stringify(event));
  }

  private upsertFile(event: Extract<DashboardEvent, { type: "file.updated" }>): void {
    const projectId = event.project?.id ?? "";
    const old = this.db.prepare("SELECT updated_at AS stamp FROM file_knowledge WHERE installation_id=? AND project_id=? AND path=?")
      .get(event.installationId, projectId, event.path);
    if (old && Number(old.stamp) > event.updatedAt) return;
    this.db.prepare(`INSERT INTO file_knowledge (installation_id, project_id, path, updated_at, event_json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(installation_id, project_id, path) DO UPDATE SET updated_at=excluded.updated_at, event_json=excluded.event_json`)
      .run(event.installationId, projectId, event.path, event.updatedAt, JSON.stringify(event));
    if (projectId) {
      this.db.prepare("DELETE FROM file_knowledge WHERE installation_id=? AND project_id='' AND path=?").run(event.installationId, event.path);
    }
  }

  private replaceEdges(event: Extract<DashboardEvent, { type: "file.edges" }>): void {
    const projectId = event.project?.id ?? "";
    this.db.prepare("DELETE FROM file_edges WHERE installation_id=? AND project_id=? AND from_path=?").run(event.installationId, projectId, event.fromPath);
    if (projectId) {
      this.db.prepare("DELETE FROM file_edges WHERE installation_id=? AND project_id='' AND from_path=?").run(event.installationId, event.fromPath);
    }
    const insert = this.db.prepare("INSERT INTO file_edges VALUES (?, ?, ?, ?, ?, ?)");
    for (const edge of event.edges) {
      insert.run(event.installationId, projectId, event.fromPath, edge.toPath, edge.kind, event.occurredAt);
    }
  }

  private upsertProfile(event: Extract<DashboardEvent, { type: "profile.updated" }>): void {
    const old = this.db.prepare("SELECT updated_at AS stamp FROM profiles WHERE installation_id=?").get(event.installationId);
    if (old && Number(old.stamp) > event.occurredAt) return;
    this.db.prepare(`INSERT INTO profiles (installation_id, updated_at, event_json) VALUES (?, ?, ?)
      ON CONFLICT(installation_id) DO UPDATE SET updated_at=excluded.updated_at, event_json=excluded.event_json`)
      .run(event.installationId, event.occurredAt, JSON.stringify(event));
  }

  private upsertSettings(event: Extract<DashboardEvent, { type: "settings.updated" }>): void {
    const old = this.db.prepare("SELECT updated_at AS stamp FROM settings WHERE installation_id=?").get(event.installationId);
    if (old && Number(old.stamp) > event.updatedAt) return;
    this.db.prepare(`INSERT INTO settings (installation_id, updated_at, event_json) VALUES (?, ?, ?)
      ON CONFLICT(installation_id) DO UPDATE SET updated_at=excluded.updated_at, event_json=excluded.event_json`)
      .run(event.installationId, event.updatedAt, JSON.stringify(event));
  }

  private insertPrep(event: Extract<DashboardEvent, { type: "prepset.created" }>): void {
    const old = this.db.prepare("SELECT event_json FROM prep_sets WHERE event_id=?").get(event.eventId);
    if (old && old.event_json !== JSON.stringify(event)) throw new Error("Event ID already has different data");
    this.db.prepare("INSERT OR IGNORE INTO prep_sets VALUES (?, ?, ?)").run(event.eventId, event.occurredAt, JSON.stringify(event));
  }

  commits(projectId?: string): Array<CommitEvent & { coverage: CommitCoverage; uncovered: string[] }> {
    const scope = this.reviewScope("installation_id");
    const rows = this.db.prepare(`SELECT event_json FROM commit_events
      WHERE ${scope.sql}
      AND (? IS NULL OR project_id=?)
      ORDER BY occurred_at DESC, commit_sha DESC LIMIT 100`)
      .all(...scope.args, projectId ?? null, projectId ?? null)
      .map(row => JSON.parse(row.event_json as string) as CommitEvent);
    const reviewScope = this.reviewScope("json_extract(event_json, '$.installationId')");
    const reviews = this.db.prepare(`SELECT event_json FROM review_events WHERE ${reviewScope.sql}`)
      .all(...reviewScope.args)
      .map(row => JSON.parse(row.event_json as string) as ReviewEvent);
    return rows.map(commit => {
      const sourceFiles = commit.files.filter(decidesCoverage);
      const uncovered = sourceFiles.filter(file => !reviews.some(review =>
        review.project.id === commit.project.id
        && review.filePath === file
        && (review.outcome === "pass" || review.outcome === "disputed")
        && review.occurredAt > (commit.parentAt ?? 0)
        && review.occurredAt <= commit.occurredAt));
      const coverage: CommitCoverage = sourceFiles.length === 0 || uncovered.length === 0
        ? "covered"
        : uncovered.length === sourceFiles.length ? "unchecked" : "partial";
      return { ...commit, coverage, uncovered };
    });
  }

  history(limit = 50, offset = 0, projectId?: string): ReviewEvent[] {
    const scope = this.reviewScope("json_extract(event_json, '$.installationId')");
    return this.db.prepare(`SELECT event_json FROM review_events
      WHERE ${scope.sql}
      AND (? IS NULL OR json_extract(event_json, '$.project.id')=?)
      ORDER BY occurred_at DESC, event_id DESC LIMIT ? OFFSET ?`)
      .all(...scope.args, projectId ?? null, projectId ?? null, limit, offset)
      .map(r => JSON.parse(r.event_json as string));
  }

  /** Aggregate every saved review, independently of History pagination. */
  projects(): ProjectSummary[] {
    const scope = this.reviewScope("json_extract(event_json, '$.installationId')");
    const rows = this.db.prepare(`WITH reviews AS (
      SELECT event_id, occurred_at,
        json_extract(event_json, '$.project.id') AS project_id,
        json_extract(event_json, '$.project.name') AS project_name,
        json_extract(event_json, '$.score') AS score
      FROM review_events
      WHERE ${scope.sql}
    ), latest AS (
      SELECT project_id, project_name,
        ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY occurred_at DESC, event_id DESC) AS position
      FROM reviews
    )
    SELECT r.project_id, l.project_name, MAX(r.occurred_at) AS last_activity,
      COUNT(*) AS total, COUNT(r.score) AS scored, AVG(r.score) * 5 AS average
    FROM reviews r JOIN latest l ON r.project_id=l.project_id AND l.position=1
    GROUP BY r.project_id, l.project_name
    ORDER BY last_activity DESC, r.project_id ASC`).all(...scope.args);
    return rows.map(row => ({
      id: String(row.project_id), name: String(row.project_name),
      lastActivityAt: Number(row.last_activity), totalChecks: Number(row.total),
      scoredChecks: Number(row.scored), unscoredChecks: Number(row.total) - Number(row.scored),
      averageScoreOutOfFive: row.average === null ? null : Number(row.average),
    }));
  }

  growth(days: 7 | 30 | null, now = Date.now()) {
    const since = days === null ? 0 : now - days * 86400000;
    const scope = this.reviewScope("json_extract(event_json, '$.installationId')");
    const events: ReviewEvent[] = this.db.prepare(`SELECT event_json FROM review_events
      WHERE occurred_at>=? AND occurred_at<=? AND ${scope.sql}
      ORDER BY occurred_at`)
      .all(since, now, ...scope.args).map(r => JSON.parse(r.event_json as string));
    const summarize = (rows: ReviewEvent[]) => {
      const scored = rows.filter(e => e.score !== null);
      return {
        totalChecks: rows.length,
        completedChecks: scored.length,
        bypassedChecks: rows.filter(e => e.outcome === "bypass").length,
        averageScoreOutOfFive: scored.length ? scored.reduce((s, e) => s + e.score! * 5, 0) / scored.length : null,
        points: scored.map(e => ({ eventId: e.eventId, timestamp: e.occurredAt, scoreOutOfFive: e.score! * 5 })),
      };
    };
    const all = summarize(events);
    const first = summarize(events.filter(e => e.retries === 0));
    return { days, ...all, firstTry: { completedChecks: first.completedChecks, averageScoreOutOfFive: first.averageScoreOutOfFive } };
  }

  home(): HomeSummary {
    const scope = this.reviewScope("json_extract(r.event_json, '$.installationId')");
    const rows = this.db.prepare(`WITH evidence AS (
      SELECT DISTINCT r.event_id, r.occurred_at, tag.value AS concept,
        json_extract(r.event_json, '$.score') AS score,
        json_extract(r.event_json, '$.filePath') AS file_path,
        json_extract(r.event_json, '$.project.id') AS project_id,
        json_extract(r.event_json, '$.project.name') AS project_name
      FROM review_events r, json_each(r.event_json, '$.concepts') tag
      WHERE json_extract(r.event_json, '$.score') IS NOT NULL
        AND tag.type='text' AND trim(tag.value)<>''
        AND ${scope.sql}
    ), representative AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY concept
        ORDER BY (file_path IS NULL) ASC, occurred_at DESC, event_id DESC) AS position
      FROM evidence
    ), averages AS (
      SELECT concept, AVG(score) AS average, COUNT(*) AS samples FROM evidence GROUP BY concept
    )
    SELECT a.concept, a.average, a.samples, r.file_path, r.project_id, r.project_name
    FROM averages a JOIN representative r ON r.concept=a.concept AND r.position=1
    ORDER BY a.average ASC, a.samples DESC, a.concept ASC LIMIT 3`).all(...scope.args);
    const weakPoints: WeakPoint[] = rows.map(row => ({
      concept: String(row.concept), averageScore: Number(row.average), scoredChecks: Number(row.samples),
      filePath: row.file_path === null ? null : String(row.file_path),
      project: { id: String(row.project_id), name: String(row.project_name) },
    }));
    return { recentChecks: this.history(3), weakPoints };
  }

  mastery(): unknown[] { return this.rows("concept_mastery"); }
  /** Cards that can be reviewed. Ones with no function, or whose function is gone, stay stored but are left out. */
  recall(dueNow?: number): RecallEvent[] {
    const rows = (this.rows("recall_cards") as RecallEvent[]).filter(row => row.cardId && !row.retired);
    return (dueNow === undefined ? rows : rows.filter(row => row.dueAt <= dueNow)).sort((a, b) => a.dueAt - b.dueAt);
  }
  files(): unknown[] { return this.rows("file_knowledge"); }
  edges(): { fromPath: string; toPath: string; kind: string; projectId: string }[] {
    const scope = this.reviewScope("installation_id");
    return this.db.prepare(`SELECT project_id, from_path, to_path, kind FROM file_edges
      WHERE ${scope.sql} ORDER BY from_path, to_path`).all(...scope.args)
      .map(row => ({
        projectId: String(row.project_id ?? ""),
        fromPath: String(row.from_path),
        toPath: String(row.to_path),
        kind: String(row.kind),
      }));
  }
  settings(): unknown | null {
    const scope = this.reviewScope("installation_id");
    const row = this.db.prepare(`SELECT event_json FROM settings
      WHERE ${scope.sql} ORDER BY updated_at DESC LIMIT 1`).get(...scope.args);
    return row ? JSON.parse(row.event_json as string) : null;
  }
  profile(): unknown | null {
    const scope = this.reviewScope("installation_id");
    const row = this.db.prepare(`SELECT event_json FROM profiles
      WHERE ${scope.sql} LIMIT 1`).get(...scope.args);
    return row ? JSON.parse(row.event_json as string) : null;
  }
  prepSets(): unknown[] { return this.rows("prep_sets"); }

  interviewOwner(): string { return this.activeInstall() ?? "desktop"; }

  saveInterview(id: string, installationId: string, projectId: string, createdAt: number, updatedAt: number, status: string, json: string): void {
    this.db.prepare(`INSERT INTO interviews (id, installation_id, project_id, created_at, updated_at, status, session_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, status=excluded.status, session_json=excluded.session_json`)
      .run(id, installationId, projectId, createdAt, updatedAt, status, json);
  }

  loadInterviews(): string[] {
    const scope = this.reviewScope("installation_id");
    return this.db.prepare(`SELECT session_json FROM interviews WHERE ${scope.sql} ORDER BY created_at DESC`)
      .all(...scope.args).map((row) => String(row.session_json));
  }

  activeScenario(): string | null {
    const row = this.db.prepare("SELECT name FROM demo_active WHERE id=1").get();
    return row ? String(row.name) : null;
  }

  loadDemo(name: string, events: DashboardEvent[]): string {
    this.db.exec(`DELETE FROM review_events WHERE json_extract(event_json, '$.installationId') LIKE 'demo-%';
      DELETE FROM concept_mastery WHERE installation_id LIKE 'demo-%';
      DELETE FROM recall_cards WHERE installation_id LIKE 'demo-%';
      DELETE FROM file_knowledge WHERE installation_id LIKE 'demo-%';
      DELETE FROM file_edges WHERE installation_id LIKE 'demo-%';
      DELETE FROM profiles WHERE installation_id LIKE 'demo-%';
      DELETE FROM settings WHERE installation_id LIKE 'demo-%';
      DELETE FROM interviews WHERE installation_id LIKE 'demo-%';
      DELETE FROM commit_events WHERE installation_id LIKE 'demo-%';
      DELETE FROM rank_state;`);
    for (const event of events) this.insert(event);
    this.db.prepare("INSERT INTO demo_active (id, name) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name").run(name);
    return name;
  }

  clearActive(): void {
    this.db.prepare("DELETE FROM demo_active").run();
  }

  rank(now = Date.now()) {
    const reviews = this.history(10000, 0);
    // Answers with no recognized concept are stored as "unspecified", which is not something to master.
    const mastery = (this.mastery() as { concept?: string; mastery?: number }[])
      .filter((row) => (CANONICAL_CONCEPTS as readonly string[]).includes(row.concept ?? ""))
      .map((row) => Number(row.mastery)).filter((value) => Number.isFinite(value));
    const recall = this.recall().map((row) => ({
      lastReview: Number(row.lastReview) || 0,
      stability: Number(row.stability) || 0.1,
      repetitions: Number(row.repetitions) || 0,
      topic: row.topic,
    }));
    const stats = rankStats({
      mastery,
      recall,
      reviews: reviews.map((review) => ({
        groupId: review.groupId, occurredAt: review.occurredAt, outcome: review.outcome, source: review.source, answer: review.answer,
      })),
      now,
    });
    const week = weekKey(now);
    const active = reviews.some((review) => weekKey(review.occurredAt) === week);
    const stored = this.rankSnapshot();
    const settled = settleRank(stored, stats, week, active);
    const shown = !active && stored ? stored.stats : stats;
    if (settled.snapshot) {
      this.db.prepare(`INSERT INTO rank_state (id, stage, week, missed_json, stats_json) VALUES ('local', ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET stage=excluded.stage, week=excluded.week, missed_json=excluded.missed_json, stats_json=excluded.stats_json`)
        .run(settled.snapshot.stage, settled.snapshot.week, JSON.stringify(settled.snapshot.missed), JSON.stringify(settled.snapshot.stats));
    }
    return { stage: settled.stage, stats: shown, frozen: !active && !!stored };
  }

  map(now = Date.now(), projectId?: string) {
    const stored = this.files() as (FileKnowledge & { concepts?: string[]; topic?: string; project?: { id?: string; name?: string } })[];
    const inferred = this.projectsByPath();
    const resolved = stored.map((file) => {
      const project = file.project?.id
        ? { id: file.project.id, name: file.project.name || file.project.id }
        : inferred.get(file.path) ?? { id: "", name: "" };
      return { ...file, project };
    }).filter((file, _index, all) => {
      if (file.project.id) return true;
      return !all.some((other) => other.path === file.path && other.project.id);
    });
    const visible = projectId ? resolved.filter((file) => file.project.id === projectId) : resolved;
    const conceptOf = new Map(visible.map((file) => [file.project.id + "\0" + file.path, file.concepts?.[0] ?? ""]));
    const topicOf = new Map(visible.map((file) => [file.project.id + "\0" + file.path, file.topic ?? ""]));
    // Most overdue first, so a file's first card is the one to review next.
    const cards = new Map<string, RecallEvent[]>();
    for (const card of this.recall()) {
      const key = (card.project?.id ?? "") + "\0" + (card.filePath ?? "");
      cards.set(key, [...(cards.get(key) ?? []), card]);
    }
    const cardsOf = (file: (typeof visible)[number]) => cards.get(file.project.id + "\0" + file.path) ?? [];
    const files = fileUnderstanding(visible, this.mastery() as ConceptMastery[], cardsOf, now)
      .map((file, index) => {
        const source = visible[index];
        const key = source.project.id + "\0" + file.path;
        const next = cardsOf(source)[0];
        return {
          ...file,
          ...(next?.cardId ? { review: { cardId: next.cardId, ...(next.editor ? { editor: next.editor } : {}) } } : {}),
          concept: conceptOf.get(key) ?? "",
          topic: topicOf.get(key) ?? "",
          projectId: source.project.id,
          projectName: source.project.name,
        };
      });
    const known = new Set(files.map((file) => file.projectId + "\0" + file.path));
    const edges = this.edges().flatMap((edge) => {
      const owner = edge.projectId || inferred.get(edge.fromPath)?.id || "";
      if (projectId && owner !== projectId) return [];
      if (!known.has(owner + "\0" + edge.fromPath) || !known.has(owner + "\0" + edge.toPath)) return [];
      return [{ fromPath: edge.fromPath, toPath: edge.toPath, kind: edge.kind, projectId: owner }];
    });
    return { files, edges, projectId: projectId ?? null };
  }

  private projectsByPath(): Map<string, { id: string; name: string }> {
    const scope = this.reviewScope("json_extract(event_json, '$.installationId')");
    const rows = this.db.prepare(`SELECT json_extract(event_json, '$.filePath') AS path,
        json_extract(event_json, '$.project.id') AS project_id,
        json_extract(event_json, '$.project.name') AS project_name,
        occurred_at
      FROM review_events WHERE ${scope.sql} AND json_extract(event_json, '$.filePath') IS NOT NULL
      ORDER BY occurred_at DESC`).all(...scope.args);
    const found = new Map<string, { id: string; name: string }>();
    for (const row of rows) {
      const path = String(row.path ?? "");
      const id = String(row.project_id ?? "");
      if (!path || !id || found.has(path)) continue;
      found.set(path, { id, name: String(row.project_name ?? "") || id });
    }
    return found;
  }

  private rankSnapshot(): RankSnapshot | null {
    const row = this.db.prepare("SELECT stage, week, missed_json, stats_json FROM rank_state WHERE id='local'").get();
    if (!row) return null;
    return {
      stage: String(row.stage) as RankStage,
      week: String(row.week),
      missed: JSON.parse(String(row.missed_json)),
      stats: JSON.parse(String(row.stats_json)),
    };
  }

  /** Questions from one edit, with how many graded answers passed. */
  checks(): { groupId: string; asked: number; passed: number; filePath: string | null }[] {
    const events = this.history(1000, 0);
    const groups = new Map<string, { asked: number; passed: number; filePath: string | null }>();
    for (const event of events) {
      const graded = event.score !== null;
      const current = groups.get(event.groupId) ?? { asked: 0, passed: 0, filePath: event.filePath };
      if (graded) {
        current.asked += 1;
        if (event.outcome === "pass" || event.outcome === "disputed") current.passed += 1;
      }
      if (!current.filePath) current.filePath = event.filePath;
      groups.set(event.groupId, current);
    }
    return [...groups.entries()].map(([groupId, group]) => ({ groupId, ...group }));
  }

  private activeInstall(): string | null {
    if (demoView.getStore() !== true) return null;
    const name = this.activeScenario();
    return name ? "demo-" + name : null;
  }

  private reviewScope(expr: string): { sql: string; args: (string | null)[] } {
    const install = this.activeInstall();
    if (install) return { sql: `${expr}=?`, args: [install] };
    return { sql: `(${expr} IS NULL OR (${expr} NOT LIKE 'demo-%' AND ${expr} NOT LIKE 'sample-%'))`, args: [] };
  }

  private rows(table: string): unknown[] {
    const scope = this.reviewScope("installation_id");
    return this.db.prepare(`SELECT event_json FROM ${table} WHERE ${scope.sql}`).all(...scope.args)
      .map(row => JSON.parse(row.event_json as string));
  }

  get lastReceivedAt(): number | null {
    return (this.db.prepare("SELECT MAX(received_at) AS at FROM review_events").get()?.at as number | null) ?? null;
  }
  close(): void {
    try { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* Already closing. */ }
    this.db.close();
  }
}
