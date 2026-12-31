import { useEffect, useRef, useState } from "react";
import BrandLogo from "../components/BrandLogo";
import Toolbar from "../components/Toolbar";
import type { HomeSummary, RankReport } from "../../electron/contract";
import type { ReviewEvent } from "../../../../src/dashboard/protocol";
import { checkName } from "../../../../src/dashboard/checkName";
import { readGoblinName } from "../goblinName";
import { goblinSprites } from "../goblinSprites";

const GOAL_TARGET_KEY = "drawbridge-goal-target";
const GOAL_METRIC_KEY = "drawbridge-goal-metric";
const goalMetrics = ["comprehension score", "first-try score"];

const assetPathPrefix = "./assets/home";
const imgEllipse12 = `${assetPathPrefix}/e05a2.svg`;
const imgGroup = `${assetPathPrefix}/fd0ec.svg`;
const imgGroup1 = `${assetPathPrefix}/416df.svg`;
const imgGroup2 = `${assetPathPrefix}/a43e2.svg`;
const imgGroup3 = `${assetPathPrefix}/c8c72.svg`;
const imgGroup4 = `${assetPathPrefix}/5f1fb.svg`;
const imgGroup5 = `${assetPathPrefix}/2fd73.svg`;

const pasteScoreColors = ["#58805F", "#6A9A71", "#74AB7B"] as const;

const rankLabels: Record<RankReport["stage"], string> = {
  peasant: "Peasant", squire: "Squire", knight: "Knight", wizard: "Wizard", king: "King",
};

const statRows: { key: keyof RankReport["stats"]; title: string; detail: string }[] = [
  { key: "streak", title: "Streak", detail: "Checks you stayed for" },
  { key: "iq", title: "IQ", detail: "Average concept mastery" },
  { key: "recall", title: "Recall", detail: "How well you remember reviewed code" },
  { key: "range", title: "Range", detail: "Concepts above the mastery line" },
  { key: "grit", title: "Grit", detail: "Recent checks you answered" },
];

function User({ className }: { className?: string }) {
  return (
    <div
      className={className || "h-[50px] relative w-[246px]"}
      data-node-id="1:111"
      data-name="User"
    >
      <div
        className="absolute flex inset-[20%_0_20%_27.64%] items-center justify-center"
        data-node-id="1:112"
        style={{ containerType: "size" }}
      >
        <div className="flex-none h-[100cqh] w-[100cqw]">
          <p className="[word-break:break-word] font-['Inter:Regular'] font-normal leading-[0] not-italic relative text-[20px] text-white tracking-[0.4px] whitespace-nowrap">
            <span className="leading-[1.5]">{`Welcome, `}</span>
            <span className="font-['Inter:Semi_Bold'] font-semibold leading-[1.5] text-[#bddbc1]">
              user-31
            </span>
          </p>
        </div>
      </div>
      <div className="absolute aspect-[100/100] left-0 right-[79.67%] top-0" data-node-id="1:113">
        <img alt="" className="absolute block inset-0 max-w-none size-full" src={imgEllipse12} />
      </div>
    </div>
  );
}

function HomeToolbar({ className }: { className?: string }) {
  return (
    <div
      className={className || "h-[468px] relative w-[75px]"}
      data-node-id="1:4"
      data-name="Home Toolbar"
    >
      <div
        className="absolute flex inset-0 items-center justify-center"
        data-node-id="1:5"
        style={{ containerType: "size" }}
      >
        <div className="-rotate-90 flex-none h-[100cqw] w-[100cqh]">
          <div className="border border-[rgba(189,219,193,0.5)] border-solid opacity-50 relative rounded-[100px] size-full" />
        </div>
      </div>
      <div
        className="absolute flex inset-[0_83.97%_0_0] items-center justify-center"
        data-node-id="1:6"
        style={{ containerType: "size" }}
      >
        <div className="-rotate-90 flex-none h-[100cqw] w-[100cqh]">
          <div className="bg-[#bddbc1] border border-[rgba(189,219,193,0.5)] border-solid relative rounded-[100px] size-full" />
        </div>
      </div>
      <div
        className="absolute contents inset-[29.33%_88.89%_28%_4.27%]"
        data-node-id="1:7"
        style={{ containerType: "size" }}
        data-name="Home"
      >
        <div
          className="absolute flex inset-[32.58%_89.46%_31.25%_4.84%] items-center justify-center"
          data-node-id="1:10"
          style={{ containerType: "size" }}
        >
          <div className="-rotate-90 flex-none h-[100cqw] w-[100cqh]">
            <div
              className="mask-alpha mask-intersect mask-no-clip mask-no-repeat mask-position-[-2.44px_-2.667px] mask-size-[32px_32px] relative size-full"
              style={{ maskImage: `url("${imgGroup}")` }}
              data-name="Group"
            >
              <img alt="" className="absolute block inset-0 max-w-none size-full" src={imgGroup1} />
            </div>
          </div>
        </div>
      </div>
      <div
        className="absolute contents inset-[29.33%_60.68%_28%_32.48%]"
        data-node-id="1:12"
        style={{ containerType: "size" }}
        data-name="History Light"
      >
        <div
          className="absolute flex inset-[32.89%_61.25%_31.56%_33.05%] items-center justify-center"
          data-node-id="1:15"
          style={{ containerType: "size" }}
        >
          <div className="-rotate-90 flex-none h-[100cqw] w-[100cqh]">
            <div
              className="mask-alpha mask-intersect mask-no-clip mask-no-repeat mask-position-[-2.667px_-2.667px] mask-size-[32px_32px] relative size-full"
              style={{ maskImage: `url("${imgGroup2}")` }}
              data-name="Group"
            >
              <div className="absolute inset-[-4.69%]">
                <img alt="" className="block max-w-none size-full" src={imgGroup3} />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div
        className="absolute contents inset-[29.33%_32.48%_28%_60.68%]"
        data-node-id="1:20"
        style={{ containerType: "size" }}
        data-name="Growth Light"
      >
        <div
          className="absolute flex inset-[32.89%_33.05%_31.56%_61.25%] items-center justify-center"
          data-node-id="1:23"
          style={{ containerType: "size" }}
        >
          <div className="-rotate-90 flex-none h-[100cqw] w-[100cqh]">
            <div
              className="mask-alpha mask-intersect mask-no-clip mask-no-repeat mask-position-[-2.667px_-2.667px] mask-size-[32px_32px] relative size-full"
              style={{ maskImage: `url("${imgGroup2}")` }}
              data-name="Group"
            >
              <div className="absolute inset-[-4.69%]">
                <img alt="" className="block max-w-none size-full" src={imgGroup4} />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div
        className="absolute contents inset-[29.33%_4.27%_28%_88.89%]"
        data-node-id="1:27"
        style={{ containerType: "size" }}
        data-name="Map Light"
      >
        <div
          className="absolute flex inset-[31.96%_4.63%_30.63%_89.24%] items-center justify-center"
          data-node-id="1:30"
          style={{ containerType: "size" }}
        >
          <div className="-rotate-90 flex-none h-[100cqw] w-[100cqh]">
            <div
              className="mask-alpha mask-intersect mask-no-clip mask-no-repeat mask-position-[-1.973px_-1.659px] mask-size-[32px_32px] relative size-full"
              style={{ maskImage: `url("${imgGroup}")` }}
              data-name="Group"
            >
              <img alt="" className="absolute block inset-0 max-w-none size-full" src={imgGroup5} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function GoblinCard({ rank }: { rank: RankReport | null }) {
  const stage = rank ? rankLabels[rank.stage] : "Peasant";
  const [name] = useState(readGoblinName);
  return (
    <section className="home-glass-card absolute left-[174px] top-[346px] h-[368px] w-[582px] rounded-[32px]">
      <h2 className="absolute left-[27px] top-[22px] font-['Inter:Semi_Bold'] text-[14px] leading-[21px] font-semibold text-[#6c7b6e]">Your goblin</h2>
      <img alt="" className="goblin-portrait" src={goblinSprites[rank?.stage ?? "peasant"]} />
      <p className="absolute top-[258px] left-8 right-8 truncate text-center font-['Inter:Bold'] text-[28px] leading-[36px] font-bold text-[#bddbc1]">{name}</p>
      <p className="absolute top-[308px] left-1/2 flex h-[28px] -translate-x-1/2 items-center rounded-full bg-[#bddbc1] px-[14px] font-['Inter:Bold'] text-[14px] leading-[21px] font-bold text-[#0a0c0b]">{stage}</p>
    </section>
  );
}

function StatsCard({ rank }: { rank: RankReport | null }) {
  return (
    <section className="home-glass-card absolute left-[782px] top-[346px] h-[368px] w-[582px] rounded-[32px]">
      <h2 className="absolute left-[27px] top-[22px] font-['Inter:Semi_Bold'] text-[14px] leading-[21px] font-semibold text-[#6c7b6e]">
        Stats{rank?.frozen ? " · Quiet week" : ""}
      </h2>
      <div className="absolute top-[58px] right-[27px] left-[27px]">
        {statRows.map((stat, rowIndex) => {
          const value = rank ? rank.stats[stat.key] : 0;
          const filled = Math.round(Number(value) / 10);
          return (
            <div className={`relative h-[58px] ${rowIndex > 0 ? "border-t border-white/[0.08]" : ""}`} key={stat.key}>
              <p className="absolute top-[8px] left-0 font-['Inter:Semi_Bold'] text-[16px] leading-[24px] font-semibold text-[#bddbc1]">{stat.title}</p>
              <p className="absolute top-[32px] left-0 font-['Inter:Medium'] text-[13px] leading-[20px] font-medium text-[#74ab7b]">{stat.detail}</p>
              <p className="absolute top-[8px] right-0 font-['Inter:Semi_Bold'] text-[16px] leading-[24px] font-semibold text-[#bddbc1]">{Math.round(Number(value))}</p>
              <div className="absolute top-[36px] right-0 flex gap-[3px]" aria-hidden="true">
                {Array.from({ length: 10 }, (_, blockIndex) => (
                  <span className={`h-[6px] w-[12px] rounded-[1.5px] ${blockIndex < filled ? "bg-[#74ab7b]" : "bg-[#2b3530]"}`} key={blockIndex} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PasteDial({ review, index, loading, onOpen }: { review?: ReviewEvent; index: number; loading: boolean; onOpen: (eventId: string) => void }) {
  const score = review?.score ?? null;
  const filledTicks = score === null ? 0 : Math.round(score * 60);
  const label = loading ? "Loading" : !review ? "No check" : score === null ? "Not scored" :
    (score * 100).toLocaleString(undefined, { maximumFractionDigits: 1 }) + "%";
  const named = review ? checkName(review) : null;

  return (
    <article className="relative h-[146px] w-[174px]" aria-label={"Recent check " + (index + 1)}
      title={review ? review.project.name + " · " + review.outcome + " · " + review.question : "No saved check"}>
      <div className="absolute top-[11px] left-[46px] h-[82px] w-[82px]">
        {Array.from({ length: 60 }, (_, tickIndex) => (
          <span
            className={`absolute top-0 left-[39.9px] h-[11px] w-[2.2px] origin-[1.1px_41px] rounded-full ${
              tickIndex < filledTicks ? "bg-[#74ab7b]" : "bg-[#26302a]"
            }`}
            key={tickIndex}
            aria-hidden="true"
            style={{ transform: `rotate(${-tickIndex * 6}deg)` }}
          />
        ))}
        <strong
          className="absolute inset-0 flex items-center justify-center font-['Inter:Semi_Bold'] text-[22px] leading-[33px] font-semibold"
          style={{ color: pasteScoreColors[index], fontSize: score === null ? 13 : undefined }}
        >
          {label}
        </strong>
      </div>
      {named && <>
        <p className="absolute top-[99px] left-0 w-full truncate text-center font-['Inter:Semi_Bold'] text-[13px] leading-[20px] font-semibold text-[#74ab7b]">{named.name}</p>
        <p className="absolute top-[119px] left-0 w-full truncate text-center font-['Inter:Medium'] text-[12px] leading-[18px] font-medium text-[#748376]">{named.detail}</p>
      </>}
      {review && named && <button aria-label={"Open " + named.name + " in History"} className="recent-check-open" type="button"
        onClick={() => onOpen(review.eventId)} />}
    </article>
  );
}

function RecentPastesCard({ reviews, loading, onOpen }: { reviews: ReviewEvent[]; loading: boolean; onOpen: (eventId: string) => void }) {
  return (
    <section className="absolute top-[742px] left-[782px] h-[240px] w-[582px]">
      <div className="absolute inset-0 rounded-[20px] border border-[rgba(189,219,193,0.5)] bg-[#2b2b2b] opacity-50" />
      <h2 className="absolute top-[28px] left-[19px] font-['Inter:Semi_Bold'] text-[14px] leading-[21px] font-semibold text-[#748376]">
        Recent checks
      </h2>
      <div className="absolute top-[78px] left-[20px] flex gap-[10px]">
        {[0, 1, 2].map(index => (
          <PasteDial index={index} key={reviews[index]?.eventId ?? index} review={reviews[index]} loading={loading} onOpen={onOpen} />
        ))}
      </div>
    </section>
  );
}

export default function DashboardDrawbridge({ dataVersion, onOpenProjects, onOpenCheck }: { dataVersion: number; onOpenProjects: () => void; onOpenCheck: (eventId: string) => void }) {
  const [home, setHome] = useState<HomeSummary>({ recentChecks: [], weakPoints: [] });
  const [rank, setRank] = useState<RankReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const requestNumber = useRef(0);
  const loaded = useRef(false);
  async function refresh() {
    const request = ++requestNumber.current;
    // Once there is something to show, an update replaces it without a loading state in between.
    const quiet = loaded.current;
    if (!quiet) { setLoading(true); setError(""); }
    try {
      if (!window.drawbridge) throw new Error("Open the desktop app to connect to saved reviews.");
      const result = await window.drawbridge.readHome();
      const rankResult = await window.drawbridge.readRank();
      if (request !== requestNumber.current) return;
      if (!result.ok) throw new Error(result.error);
      setHome(result.data);
      loaded.current = true;
      setRank(rankResult.ok ? rankResult.data : null);
    } catch (e) {
      if (request !== requestNumber.current || quiet) return;
      setHome({ recentChecks: [], weakPoints: [] });
      setRank(null);
      setError(e instanceof Error ? e.message : "Home data unavailable. Check the backend and Refresh.");
    } finally {
      if (request === requestNumber.current) setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
    return () => { requestNumber.current++; };
  }, [dataVersion]);
  const [goalTarget, setGoalTarget] = useState(() => {
    const stored = Number(window.localStorage.getItem(GOAL_TARGET_KEY));
    return Number.isFinite(stored) && stored >= 0 && stored <= 100 ? stored : 80;
  });
  const [goalMetric, setGoalMetric] = useState(() => {
    const stored = window.localStorage.getItem(GOAL_METRIC_KEY);
    return stored && goalMetrics.includes(stored) ? stored : goalMetrics[0];
  });
  const [draftTarget, setDraftTarget] = useState(String(goalTarget));
  const [draftMetric, setDraftMetric] = useState(goalMetric);
  const [isEditing, setIsEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isEditing) inputRef.current?.focus();
  }, [isEditing]);

  const beginEditing = () => {
    setDraftTarget(String(goalTarget));
    setDraftMetric(goalMetric);
    setIsEditing(true);
  };

  const saveGoal = () => {
    const next = Math.min(100, Math.max(0, Math.round(Number(draftTarget))));
    if (!Number.isFinite(next)) return;
    setGoalTarget(next);
    setGoalMetric(draftMetric);
    window.localStorage.setItem(GOAL_TARGET_KEY, String(next));
    window.localStorage.setItem(GOAL_METRIC_KEY, draftMetric);
    setIsEditing(false);
  };

  return (
    <div
      className="relative size-full"
      data-node-id="1:98"
      data-name="Dashboard Drawbridge"
    >
      {error && <p className="home-data-status home-data-error" role="alert">
        Home data unavailable. <button className="home-text-button" type="button" onClick={() => void refresh()}>Try again</button>
      </p>}
      <Toolbar active="home" />
      <div className="absolute contents left-[174px] top-[41px]" data-node-id="1:108">
        <div className="absolute contents inset-[4.2%_75.49%_91.41%_12.08%]" data-node-id="1:109">
          <BrandLogo className="absolute top-[45px] left-[184px] h-[70px] w-[190px] object-contain" />
        </div>
        <GoblinCard rank={rank} />
        <StatsCard rank={rank} />
        <section aria-label="Weak points" className="home-weak-points">
          {[0, 1, 2].map(index => {
            const point = home.weakPoints[index];
            const name = loading ? "Loading…" : error ? "Unavailable" : point?.concept ??
              (home.weakPoints.length ? "No more concepts" : "Not assessed yet");
            const file = point?.filePath?.split(/[\\/]/).pop() ?? "No linked file";
            const percent = point ? (point.averageScore * 100).toLocaleString(undefined, { maximumFractionDigits: 1 }) + "%" : "";
            const empty = loading ? "Fetching saved reviews" : error ? "Check backend and Refresh" : "No scored concept evidence";
            return <article key={index} className="home-weak-card" aria-label={"Weak point " + (index + 1)}
              style={{ left: 174 + index * 420 }}
              title={point ? point.project.name + " · " + (point.filePath ?? "No linked file") +
                " · Mean assessment across " + point.scoredChecks + " tagged checks" : empty}>
              <p className="home-weak-label">Weak Point #{index + 1}</p>
              <p className="home-weak-concept">{name}</p>
              <p className="home-weak-file">{point ? file : empty}</p>
              <p className="home-weak-evidence">{point ? percent : ""}</p>
            </article>;
          })}
        </section>
        <div className="absolute contents left-[174px] top-[742px]" data-node-id="1:142">
          <div
            className="absolute left-[174px] top-[742px] h-[240px] w-[582px] rounded-[20px] border border-[rgba(189,219,193,0.5)] bg-[#2b2b2b] opacity-50"
            data-node-id="1:143"
          />
          <p
            className="[word-break:break-word] absolute font-['Inter:Bold'] font-bold h-[26px] leading-[1.5] left-[194px] not-italic text-[17px] text-[rgba(189,219,193,0.5)] top-[764px] tracking-[0.34px] w-[261px]"
            data-node-id="1:144"
          >
            Weekly Goal · <button className="home-text-button" type="button" onClick={onOpenProjects}>Projects</button>
          </p>
          <p className="absolute left-[194px] top-[798px] font-['Inter:Medium'] text-[13px] text-[#6c7b6e]">
            Week of {new Date(Date.now() - ((new Date().getDay() + 6) % 7) * 86400000).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}
          </p>
          {isEditing ? (
            <button className="goal-done" type="button" onMouseDown={(event) => event.preventDefault()} onClick={saveGoal}>Done</button>
          ) : (
            <button aria-label="Edit weekly goal" className="goal-pencil" onClick={beginEditing} type="button">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3Z" />
                <path fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" d="M13.5 6.5l3 3" />
              </svg>
            </button>
          )}
          {isEditing ? (
            <p className="goal-editor absolute left-[193px] top-[822px] w-[544px] text-[28px] leading-[1.4] text-[#f6f6f6]"
              onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) saveGoal(); }}>
              Raise your{" "}
              <select aria-label="Goal metric" value={draftMetric} onChange={(event) => setDraftMetric(event.target.value)}>
                {goalMetrics.map((metric) => <option key={metric} value={metric}>{metric}</option>)}
              </select>
              {" "}to{" "}
              <input aria-label="Goal percent" ref={inputRef} inputMode="numeric" value={draftTarget}
                onChange={(event) => setDraftTarget(event.target.value.replace(/[^\d]/g, "").slice(0, 3))}
                onKeyDown={(event) => {
                  if (event.key === "Enter") saveGoal();
                  if (event.key === "Escape") setIsEditing(false);
                }} />
              %.
            </p>
          ) : (
            <p
              className="[word-break:break-word] absolute font-['Inter:Medium'] font-medium h-[89px] leading-[0] left-[193px] not-italic text-[#bddbc1] text-[30px] top-[836px] tracking-[0.6px] w-[544.019px]"
              data-node-id="1:147"
            >
              <span className="leading-[1.5] text-[#f6f6f6]">Raise your {goalMetric} to </span>
              <span className="leading-[1.5] text-[#74ab7b]">{goalTarget}%.</span>
            </p>
          )}
        </div>
        <RecentPastesCard reviews={home.recentChecks} loading={loading} onOpen={onOpenCheck} />
      </div>
    </div>
  );
}
