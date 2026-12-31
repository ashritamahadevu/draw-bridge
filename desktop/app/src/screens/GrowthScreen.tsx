import { useEffect, useMemo, useState } from "react";
import BrandLogo from "../components/BrandLogo";
import Toolbar from "../components/Toolbar";
import type { GrowthPage } from "../../electron/contract";
import { goblinSprites } from "../goblinSprites";

const empty: GrowthPage = {
  days: null, totalChecks: 0, completedChecks: 0, bypassedChecks: 0,
  averageScoreOutOfFive: null, firstTry: { completedChecks: 0, averageScoreOutOfFive: null }, points: [],
};
const DAY = 86400000;
const GOAL_KEY = "drawbridge-goal-target";

function monday(timestamp: number): number {
  const date = new Date(timestamp);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() - day + 1);
  return utc.getTime();
}

function weekLabel(start: number): string {
  return new Date(start).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

export default function GrowthScreen({ dataVersion }: { dataVersion: number }) {
  const [weeksBack] = useState<6 | 12 | 0>(6);
  const [page, setPage] = useState<GrowthPage>(empty);
  const [goal, setGoal] = useState(80);
  const [tab, setTab] = useState<"summary" | "topics">("summary");
  const [topics, setTopics] = useState<{ concept: string; filePath: string | null; averageScore: number }[]>([]);
  const [error, setError] = useState("");
  const [goblin, setGoblin] = useState(goblinSprites.peasant);

  useEffect(() => {
    const stored = Number(window.localStorage.getItem(GOAL_KEY));
    if (Number.isFinite(stored) && stored >= 0 && stored <= 100) setGoal(stored);
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (!window.drawbridge) throw new Error("Open the desktop app to load growth.");
        const result = await window.drawbridge.readGrowth("all");
        if (!active) return;
        if (!result.ok) throw new Error(result.error);
        setPage(result.data);
        setError("");
        const [home, rank] = await Promise.all([window.drawbridge.readHome(), window.drawbridge.readRank()]);
        if (!active) return;
        if (home.ok) setTopics(home.data.weakPoints);
        if (rank.ok) setGoblin(goblinSprites[rank.data.stage]);
      } catch (e) {
        if (!active) return;
        setPage(empty);
        setError(e instanceof Error ? e.message : "Growth is unavailable.");
      }
    })();
    return () => { active = false; };
  }, [dataVersion]);

  const weeks = useMemo(() => {
    const end = monday(Date.now());
    const count = weeksBack === 0 ? 8 : weeksBack;
    const slots = Array.from({ length: count }, (_, index) => end - (count - 1 - index) * 7 * DAY);
    const sums = new Map<number, { total: number; n: number }>();
    for (const point of page.points) {
      const start = monday(point.timestamp);
      const current = sums.get(start) ?? { total: 0, n: 0 };
      current.total += Math.min(point.scoreOutOfFive, 5) / 5 * 100;
      current.n += 1;
      sums.set(start, current);
    }
    return slots.map((start) => {
      const bucket = sums.get(start);
      return { start, label: weekLabel(start), percent: bucket ? bucket.total / bucket.n : null, current: start === end };
    });
  }, [page.points, weeksBack]);

  const thisWeek = weeks.at(-1)?.percent ?? null;
  const lastWeek = weeks.at(-2)?.percent ?? null;
  const delta = thisWeek !== null && lastWeek !== null ? Math.round(thisWeek - lastWeek) : null;
  const gap = thisWeek === null ? null : Math.max(0, Math.round(goal - thisWeek));

  return (
    <div className="relative size-full live-growth">
      <Toolbar active="growth" />
      <BrandLogo className="absolute top-[45px] left-[184px] h-[70px] w-[190px] object-contain" />
      <section className="live-panel" aria-labelledby="growth-heading">
        <header className="live-panel-heading">
          <h1 id="growth-heading">Comprehension score by week</h1>
        </header>
        {error && <p className="live-hint" role="alert">{error}</p>}
        <div className="growth-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "summary"} className={tab === "summary" ? "is-on" : ""} onClick={() => setTab("summary")}>Summary</button>
          <button type="button" role="tab" aria-selected={tab === "topics"} className={tab === "topics" ? "is-on" : ""} onClick={() => setTab("topics")}>Topics</button>
        </div>
        {tab === "topics" ? <ul className="growth-topics">
          {topics.length === 0 ? <li>No scored concepts yet.</li> : topics.map(point => <li key={point.concept}>
            <strong>{point.concept}</strong>
            <span>{point.filePath?.split(/[\\/]/).pop() ?? "No linked file"}</span>
            <em>{Math.round(point.averageScore * 100)}%</em>
          </li>)}
        </ul> : <>
        <dl className="live-metrics growth-summary">
          <div><dt>This week’s score</dt><dd>{thisWeek === null ? "—" : Math.round(thisWeek) + "%"}</dd><dd className="growth-note">Average of scored checks</dd></div>
          <div><dt>Weekly goal</dt><dd>{goal}%</dd><dd className="growth-note">Set on Home</dd></div>
          <div><dt>Gap to goal</dt><dd>{gap === null ? "—" : gap === 0 ? "Met" : gap + " pts"}</dd><dd className="growth-note">Points left to reach {goal}%</dd></div>
        </dl>
        <div className="score-chart">
          <div className="score-chart-head">
            <strong>{thisWeek === null ? "—" : Math.round(thisWeek) + "%"}</strong>
            <span>{delta === null ? "No earlier week to compare" : delta >= 0 ? `Up ${delta} from last week` : `Down ${Math.abs(delta)} from last week`}</span>
            <p><i className="is-past" />Earlier weeks<i className="is-now" />This week<i className="is-goal" />Goal {goal}%</p>
          </div>
          <div className="score-chart-plot">
            <div className="score-axis" aria-hidden="true"><span>100%</span><span>75%</span><span>50%</span><span>25%</span><span>0%</span></div>
            <div className="score-columns">
              <div className="score-grid">
                <div className="score-goal" style={{ bottom: goal + "%" }} />
                {weeks.map((week) => (
                  <div className="score-week" key={week.start} aria-label={week.label + (week.percent === null ? ", no scored checks" : ", " + Math.round(week.percent) + " percent")}>
                    {Array.from({ length: 8 }, (_, column) => (
                      <div className="score-cells" key={column}>
                        {Array.from({ length: 20 }, (_, row) => {
                          const filled = week.percent !== null && week.percent >= (19 - row) * 5;
                          return <span key={row} className={filled ? week.current ? "is-now" : "is-past" : ""} />;
                        })}
                      </div>
                    ))}
                    {week.current && (
                      <img className="score-goblin" alt="" src={goblin} style={{ bottom: (week.percent ?? 0) + "%" }} />
                    )}
                  </div>
                ))}
              </div>
              <div className="score-labels">
                {weeks.map((week) => <em key={week.start}>{week.label}</em>)}
              </div>
            </div>
          </div>
        </div>
        </>}
      </section>
    </div>
  );
}
