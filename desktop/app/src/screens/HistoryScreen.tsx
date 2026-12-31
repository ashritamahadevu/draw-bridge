import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import BrandLogo from "../components/BrandLogo";
import Toolbar from "../components/Toolbar";
import type { ReviewEvent } from "../../../../src/dashboard/protocol";
import { checkName } from "../../../../src/dashboard/checkName";
import { GOAL_LABELS } from "../../../../src/goalLabels";
import type { ConnectionStatus, ProjectSummary } from "../../electron/contract";

const pageSize = 20;
const date = (value: number | null) => {
  if (value === null) return "Never";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "Timestamp unavailable" : d.toLocaleString();
};
const score = (event: ReviewEvent) => event.score === null
  ? "Not scored" : Math.round(event.score * 100) + "%";

const statusOf = (event: ReviewEvent) => {
  if (event.score === null) return "Unscored";
  const percent = event.score * 100;
  if (percent >= 75) return "Strong";
  if (percent >= 35) return "On track";
  return "Needs review";
};
const weekStart = (value: number) => {
  const date = new Date(value);
  const monday = new Date(date);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return monday.getTime();
};
const shortDate = (value: number) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "Unavailable" : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
};

const answerOf = (event: ReviewEvent) => event.answer
  || (event.outcome === "explained" ? "You asked for the explanation instead of answering."
    : event.outcome === "bypass" ? "You skipped this check." : "No answer recorded");
/** "Explanation requested." only repeats what the answer line already says. */
const feedbackOf = (event: ReviewEvent) => event.outcome === "explained" && !event.answer ? "" : event.feedback;
const detailsOf = (event: ReviewEvent) => [
  event.goal && (GOAL_LABELS[event.goal] ?? event.goal),
  event.filePath,
  date(event.occurredAt),
].filter(Boolean).join(" · ");

type Project = Pick<ProjectSummary, "id" | "name">;
export default function HistoryScreen({ dataVersion, project, onProjectChange, checkToOpen, onCheckOpened, expanded, onExpandedChange }: {
  dataVersion: number;
  project: Project | null; onProjectChange: (project: Project | null) => void;
  /** The check picked on Home. It is opened and scrolled to once, after the first load. */
  checkToOpen: string | null; onCheckOpened: () => void;
  /** Whether the checks list takes the whole page. App keeps this, since picking a project remounts the screen. */
  expanded: boolean; onExpandedChange: (expanded: boolean) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [checks, setChecks] = useState<ReviewEvent[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<ConnectionStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [filter, setFilter] = useState<"all" | "week" | "review">("all");
  const [query, setQuery] = useState("");
  const [projectsError, setProjectsError] = useState("");
  const requestNumber = useRef(0);
  const shownVersion = useRef(dataVersion);
  const recordsRef = useRef<HTMLDivElement>(null);
  const [scrollToId, setScrollToId] = useState<string | null>(null);

  /** A quiet load keeps the open check and the page, and replaces the list only when it works. */
  async function load(nextOffset: number, quiet = false) {
    const request = ++requestNumber.current;
    if (!quiet) {
      setLoading(true);
      setExpandedId(null);
      setError("");
      setStatusError("");
      setProjectsError("");
    }
    const bridge = window.drawbridge;
    if (!bridge) {
      setError("Desktop bridge unavailable. Open this interface with npm.cmd start in desktop/app, rather than in a web browser.");
      setChecks([]);
      setStatus(null);
      setLoading(false);
      return;
    }
    try {
      const [history, connection, list] = await Promise.all([
        bridge.readHistory({ limit: 200, offset: 0, projectId: project?.id }), bridge.readStatus(),
        bridge.readProjects(),
      ]);
      if (request !== requestNumber.current || (quiet && !history.ok)) return;
      if (!history.ok) {
        setError(history.error);
        setChecks([]);
      } else {
        setChecks(history.data.checks);
        const position = checkToOpen ? history.data.checks.findIndex(event => event.eventId === checkToOpen) : -1;
        setOffset(position < 0 ? nextOffset : Math.floor(position / pageSize) * pageSize);
        if (position >= 0) {
          setExpandedId(checkToOpen);
          setScrollToId(checkToOpen);
        }
        if (checkToOpen) onCheckOpened();
        setUpdatedAt(Date.now());
      }
      setStatus(connection.ok ? connection.data : null);
      if (!connection.ok) setStatusError(connection.error);
      setProjects(list.ok ? list.data.projects : []);
      if (!list.ok) setProjectsError(list.error);
    } catch {
      if (request !== requestNumber.current || quiet) return;
      setChecks([]);
      setStatus(null);
      setError("The desktop bridge could not complete the request. Restart the desktop app and check the backend terminal.");
    } finally {
      if (request === requestNumber.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load(0);
    return () => { requestNumber.current++; };
  }, []);

  useEffect(() => {
    if (shownVersion.current === dataVersion) return;
    shownVersion.current = dataVersion;
    void load(offset, !loading && !error);
  }, [dataVersion]);

  useLayoutEffect(() => {
    const records = recordsRef.current;
    if (!scrollToId || loading || !records) return;
    const toggle = records.querySelector<HTMLElement>(`[aria-controls="${CSS.escape("details-" + scrollToId)}"]`);
    const row = toggle?.closest("tr");
    if (toggle && row) {
      // The canvas is scaled to the window, so measured distances are turned back into its own pixels.
      const box = records.getBoundingClientRect();
      const scale = box.height / records.offsetHeight || 1;
      const heading = records.querySelector("thead")?.offsetHeight ?? 0;
      records.scrollTop += (row.getBoundingClientRect().top - box.top) / scale - heading;
      toggle.focus({ preventScroll: true });
    }
    setScrollToId(null);
  }, [scrollToId, loading]);

  useEffect(() => {
    if (!expanded) return;
    const collapse = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement;
      if (event.key === "Escape" && !typing) onExpandedChange(false);
    };
    window.addEventListener("keydown", collapse);
    return () => window.removeEventListener("keydown", collapse);
  }, [expanded, onExpandedChange]);

  const thisWeek = weekStart(Date.now());
  const filtered = checks.filter(event => {
    const words = (event.concepts.join(" ") + " " + (event.topic ?? "") + " " + (event.filePath ?? "") + " " + checkName(event).name).toLowerCase();
    if (query && !words.includes(query.trim().toLowerCase())) return false;
    if (filter === "week") return weekStart(event.occurredAt) === thisWeek;
    if (filter === "review") return statusOf(event) === "Needs review";
    return true;
  });
  const visible = filtered.slice(offset, offset + pageSize);
  const weeks = [0, 1, 2].map(back => {
    const start = thisWeek - back * 7 * 86400000;
    const rows = checks.filter(event => weekStart(event.occurredAt) === start && event.score !== null);
    return { start, count: rows.length };
  });
  const page = Math.floor(offset / pageSize) + 1;
  const pagination = <div className="history-page-controls">
    <button aria-label="First page" title="First page" disabled={loading || offset === 0}
      onClick={() => setOffset(0)}>«</button>
    <button aria-label="Previous" title="Previous page" disabled={loading || offset === 0}
      onClick={() => setOffset(Math.max(0, offset - pageSize))}>‹</button>
    <span aria-label={"Page " + page}>Page {page}</span>
    <button aria-label="Next" title="Next page" disabled={loading || !!error || offset + pageSize >= filtered.length}
      onClick={() => setOffset(offset + pageSize)}>›</button>
  </div>;

  return (
    <div className="history-screen history-view relative size-full live-history-screen">
      <Toolbar active="history" />
      <BrandLogo className="absolute top-[45px] left-[184px] h-[70px] w-[190px] object-contain" />
      <section className={expanded ? "live-history is-expanded" : "live-history"} aria-labelledby="history-heading">
        <header className="live-history-heading">
          <div>
            <h1 id="history-heading">History</h1>
            <p>{project ? projects.find(p => p.id === project.id)?.name || project.name || "Unnamed project" : "All projects"}</p>
          </div>
          <div className="history-header-actions">
            <span className="history-sync" role="status"
              title={status ? "Last received: " + date(status.lastSyncedAt) + (updatedAt ? " · Refreshed: " + date(updatedAt) : "") : statusError}>
              <span className={"live-dot " + (status?.extensionConnected ? "connected" : "")} />
              {status ? status.extensionConnected ? "Connected" : "Waiting for extension" : "Status unavailable"}
            </span>
            <button className="live-button live-primary" disabled={loading} onClick={() => void load(0)}>
              {loading ? "Loading…" : "Refresh"}
            </button>
          </div>
        </header>
        {statusError && !error && <p className="live-hint">{statusError}</p>}
        <div className="history-weeks">
          {weeks.map((week, index) => <article key={week.start}>
            <p>{index === 0 ? "This week" : index === 1 ? "Last week" : "The week before"}</p>
            <strong>{week.count}</strong>
            <span>{shortDate(week.start)} · completed</span>
          </article>)}
        </div>
        <h2 className="history-section-title">Checks</h2>
        <div className="live-history-tools">
          <div className="history-filter-controls">
            {(["all", "week", "review"] as const).map(value => <button key={value} type="button"
              className={filter === value ? "history-filter is-on" : "history-filter"}
              onClick={() => { setFilter(value); setOffset(0); }}>
              {value === "all" ? "All" : value === "week" ? "This week" : "Needs review"}
            </button>)}
            <input aria-label="Search checks" className="history-search" value={query}
              placeholder="Search concept or topic" onChange={event => { setQuery(event.target.value); setOffset(0); }} />
            <label className="project-filter">
              <span className="history-project-label">Project</span>
              <select aria-label="Project" value={project?.id ?? ""} disabled={loading} onChange={e => {
                const selected = projects.find(p => p.id === e.target.value);
                onProjectChange(selected ? { id: selected.id, name: selected.name } : null);
              }}>
                <option value="">All projects</option>
                {project && !projects.some(p => p.id === project.id) &&
                  <option value={project.id}>{project.name || "Unnamed project"}</option>}
                {projects.map(p => <option key={p.id} value={p.id}>{p.name || "Unnamed project"} · {p.id.slice(0, 8)}</option>)}
              </select>
            </label>
          </div>
          <div className="history-list-controls">
            {pagination}
            <button aria-pressed={expanded} className="history-filter history-expand" type="button"
              title={expanded ? "Show the History summary again (Esc)" : "Fill the page with the checks list"}
              onClick={() => onExpandedChange(!expanded)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                  d={expanded ? "M20 10h-6V4M14 10l7-7M4 14h6v6M10 14l-7 7" : "M15 3h6v6M21 3l-7 7M9 21H3v-6M3 21l7-7"} />
              </svg>
              {expanded ? "Collapse" : "Expand"}
            </button>
          </div>
        </div>
        {projectsError && !error && <p className="live-hint">Project selector unavailable: {projectsError}</p>}
        <div className="live-records" aria-busy={loading} ref={recordsRef}>
          {loading ? <div className="live-state" role="status"><h2>Loading saved checks…</h2></div>
            : error ? <div className="live-state live-error" role="alert">
                <h2>Could not load History</h2><p>{error}</p>
              </div>
            : visible.length === 0 ? <div className="live-state">
                <h2>{offset === 0 ? "No learning checks yet" : "No more checks on this page"}</h2>
                <p>{offset === 0
                  ? "Complete a check in VS Code, then choose Refresh."
                  : "Choose Previous or Refresh to return to the newest saved checks."}</p>
              </div>
            : <table className="live-table">
                <thead><tr><th scope="col">Checks</th><th scope="col">Concepts</th><th scope="col">Date</th><th scope="col">Score</th><th scope="col">Status</th></tr></thead>
                <tbody>{visible.map(event => <Fragment key={event.eventId}>
                  {/* The button has no handler of its own: its clicks, and Enter or Space on it, reach the row. */}
                  <tr className="history-record" title="View answer and feedback"
                    onClick={() => setExpandedId(id => id === event.eventId ? null : event.eventId)}>
                    <td>
                      <button className="history-check-toggle" aria-expanded={expandedId === event.eventId}
                        aria-controls={"details-" + event.eventId} type="button">
                        <strong title={checkName(event).detail}>{checkName(event).name}<span className="history-row-project">{event.project.name || "Unnamed project"}</span><span className="history-row-chevron" aria-hidden="true">{expandedId === event.eventId ? "−" : "+"}</span></strong>
                        <span className="live-question">{event.question || "Question text unavailable"}</span>
                      </button>
                    </td>
                    <td className="history-concepts">{event.concepts.length ? event.concepts.join(", ") : "Not tagged"}</td>
                    <td className="history-date"><time title={date(event.occurredAt)}>{shortDate(event.occurredAt)}</time></td>
                    <td className="live-score">
                      <div className="history-score-value" title="Recorded assessment score">
                        <span className="history-score-blocks" aria-hidden="true">
                          {[0, 1, 2, 3, 4].map(index => <span key={index}>
                            <i style={{ width: (event.score === null ? 0 : Math.max(0, Math.min(1, event.score * 5 - index))) * 100 + "%" }} />
                          </span>)}
                        </span>
                        <strong>{score(event)}</strong>
                      </div>
                    </td>
                    <td><span className={"history-status status-" + statusOf(event).toLowerCase().replace(" ", "-")}>{statusOf(event)}</span></td>
                  </tr>
                  {expandedId === event.eventId && <tr className="history-detail-row" id={"details-" + event.eventId}>
                    <td colSpan={5}>
                      <dl className="live-details">
                        <dt>Question</dt><dd>{event.question || "No question recorded"}</dd>
                        <dt>Your answer</dt><dd>{answerOf(event)}</dd>
                        {feedbackOf(event) && <><dt>Feedback</dt><dd>{feedbackOf(event)}</dd></>}
                        {event.misconception && <><dt>Misconception</dt><dd>{event.misconception}</dd></>}
                        <dt>Details</dt><dd className="history-detail-meta">{detailsOf(event)}</dd>
                      </dl>
                    </td>
                  </tr>}
                </Fragment>)}</tbody>
              </table>}
        </div>
      </section>
    </div>
  );
}
