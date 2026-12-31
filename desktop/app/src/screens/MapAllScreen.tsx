import { useEffect, useMemo, useState } from "react";
import BrandLogo from "../components/BrandLogo";
import Toolbar from "../components/Toolbar";
import type { DueCard, MapEdge, MapFile, MapPage, ProjectSummary, ReviewLink } from "../../electron/contract";

type Filter = "all" | "review" | "strong";

const empty: MapPage = { files: [], edges: [], projectId: null };

function nameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function fileKey(file: Pick<MapFile, "path" | "projectId">): string {
  return (file.projectId ?? "") + "\0" + file.path;
}

function statusLabel(file: MapFile): string {
  if (file.status === "understood") return "Strong understanding";
  if (file.status === "in-progress") return "In progress";
  if (file.status === "skipped") return "Not a core file";
  return "Needs review";
}

function arrange(files: MapFile[], edges: MapEdge[]) {
  const links = new Map<string, number>();
  for (const edge of edges) {
    const from = (edge.projectId ?? "") + "\0" + edge.fromPath;
    const to = (edge.projectId ?? "") + "\0" + edge.toPath;
    links.set(from, (links.get(from) ?? 0) + 1);
    links.set(to, (links.get(to) ?? 0) + 1);
  }
  const hub = [...files].sort((a, b) => (links.get(fileKey(b)) ?? 0) - (links.get(fileKey(a)) ?? 0))[0];
  const rest = files.filter((file) => fileKey(file) !== (hub ? fileKey(hub) : ""));
  const placed = new Map<string, { x: number; y: number }>();
  const cx = 360;
  const cy = 300;
  if (hub) placed.set(fileKey(hub), { x: cx, y: cy });
  rest.forEach((file, index) => {
    const turn = rest.length <= 1 ? 0 : (index / rest.length) * Math.PI * 2 - Math.PI / 2;
    const neighbor = edges.some((edge) =>
      (edge.projectId ?? "") === (file.projectId ?? "") && (hub?.projectId ?? "") === (file.projectId ?? "") && (
        (edge.fromPath === file.path && edge.toPath === hub?.path) ||
        (edge.toPath === file.path && edge.fromPath === hub?.path)));
    const ring = neighbor ? 168 : 248;
    const squash = 0.82;
    placed.set(fileKey(file), {
      x: cx + Math.cos(turn) * ring,
      y: cy + Math.sin(turn) * ring * squash,
    });
  });
  return placed;
}

function bend(x1: number, y1: number, x2: number, y2: number): string {
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const dx = y1 - y2;
  const dy = x2 - x1;
  const length = Math.hypot(dx, dy) || 1;
  const bow = 28;
  return `M ${x1} ${y1} Q ${mx + (dx / length) * bow} ${my + (dy / length) * bow} ${x2} ${y2}`;
}

const hubDots = (() => {
  const radius = 36;
  const step = 5.6;
  const span = Math.ceil(radius / step);
  const dots: { x: number; y: number; r: number; fill: string }[] = [];
  for (let row = -span; row <= span; row++) {
    for (let col = -span; col <= span; col++) {
      const x = col * step;
      const y = row * step;
      const distance = Math.hypot(x, y);
      if (distance > radius) continue;
      const t = distance / radius;
      const light = Math.round(214 - t * 78);
      dots.push({ x, y, r: 1.42 - t * 0.52, fill: `rgb(${light} ${light + 4} ${light - 1})` });
    }
  }
  return dots;
})();

const editorNames: Record<string, string> = {
  vscode: "VS Code", "vscode-insiders": "VS Code Insiders", cursor: "Cursor", windsurf: "Windsurf", vscodium: "VSCodium",
};
const HINT_MS = 15_000;

type Project = Pick<ProjectSummary, "id" | "name">;

export default function MapAllScreen({ dataVersion, project, onProjectChange }: {
  dataVersion: number;
  project: Project | null; onProjectChange: (project: Project | null) => void;
}) {
  const [page, setPage] = useState<MapPage>(empty);
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [due, setDue] = useState<DueCard[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState<{ editor: string } | null>(null);
  const projectId = showAll ? undefined : project?.id;

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (!window.drawbridge) throw new Error("Open the desktop app to load the map.");
        const [list, allMap] = await Promise.all([window.drawbridge.readProjects(), window.drawbridge.readMap()]);
        if (!active) return;
        const rows = list.ok ? list.data.projects : [];
        const mapped = new Map<string, string>();
        if (allMap.ok) {
          for (const file of allMap.data.files) {
            if (file.projectId) mapped.set(file.projectId, file.projectName || file.projectId);
          }
        }
        const visible = rows.filter((item) => mapped.has(item.id));
        for (const [id, name] of mapped) {
          if (!visible.some((item) => item.id === id)) visible.push({ id, name, lastActivityAt: 0, totalChecks: 0, scoredChecks: 0, unscoredChecks: 0, averageScoreOutOfFive: null });
        }
        setProjects(visible);
        if (!showAll && !project && visible[0]) onProjectChange({ id: visible[0].id, name: visible[0].name });
      } catch {
        if (active) setProjects([]);
      }
    })();
    return () => { active = false; };
  }, [dataVersion, onProjectChange, project, showAll]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (!window.drawbridge) throw new Error("Open the desktop app to load the map.");
        if (!showAll && !projectId) return;
        const [result, dueResult] = await Promise.all([
          window.drawbridge.readMap(projectId), window.drawbridge.readDue(),
        ]);
        if (!active) return;
        if (!result.ok) throw new Error(result.error);
        setPage(result.data);
        // An update keeps the chosen file. Another project does not have it, so its first file is chosen.
        setSelected((chosen) => {
          const file = result.data.files.find((item) => fileKey(item) === chosen) ?? result.data.files[0];
          return file ? fileKey(file) : null;
        });
        setError("");
        setDue(dueResult.ok ? dueResult.data.cards.filter((card) => card.topic) : []);
      } catch (e) {
        if (!active) return;
        setPage(empty);
        setDue([]);
        setError(e instanceof Error ? e.message : "The map is unavailable.");
      }
    })();
    return () => { active = false; };
  }, [dataVersion, projectId, showAll]);

  const openReview = async (review: ReviewLink) => {
    const result = await window.drawbridge?.openRecall(review);
    setError(result && !result.ok ? result.error : "");
    // The first time, the editor asks for permission before it comes to the front, so the click can look like it did nothing.
    setOpening(result?.ok ? { editor: editorNames[review.editor ?? "vscode"] ?? "your editor" } : null);
  };
  useEffect(() => {
    if (!opening) return;
    const timer = window.setTimeout(() => setOpening(null), HINT_MS);
    return () => window.clearTimeout(timer);
  }, [opening]);
  const matches = (file: MapFile) => {
    if (filter === "strong") return file.status === "understood";
    if (filter === "review") return file.core && file.status !== "understood" && file.status !== "skipped";
    return true;
  };
  const files = page.files;
  const edges = page.edges;
  const showReview = files.some((file) => file.core && file.status !== "understood" && file.status !== "skipped");
  const showStrong = files.some((file) => file.status === "understood");
  useEffect(() => {
    if ((filter === "review" && !showReview) || (filter === "strong" && !showStrong)) setFilter("all");
  }, [filter, showReview, showStrong]);
  const current = files.find((file) => fileKey(file) === selected) ?? files[0] ?? null;
  const points = useMemo(() => arrange(files, edges), [files, edges]);
  const linked = current ? edges.filter((edge) => (edge.projectId ?? "") === (current.projectId ?? "") && (edge.fromPath === current.path || edge.toPath === current.path)) : [];
  const reviewFirst = [...page.files].filter((file) => file.core && file.status !== "skipped").sort((a, b) => a.score - b.score);
  const fileOf = (card: DueCard) => files.find((file) => file.path === card.filePath && (file.projectId ?? "") === (card.project?.id ?? ""));
  // A function whose only check was missed is due, but its file is not on the map yet.
  const visibleDue = due.filter((card) => showAll || card.project?.id === projectId);
  /** The file name, with its folders when another due function of the same name is in a file of the same name. */
  const placeOf = (card: DueCard) => {
    const path = card.filePath ?? "";
    const alike = visibleDue.some((other) => other.topic === card.topic && other.project?.id === card.project?.id
      && other.filePath !== card.filePath && nameOf(other.filePath ?? "") === nameOf(path));
    return [alike ? path : nameOf(path), showAll ? card.project?.name : ""].filter(Boolean).join(" · ");
  };
  const labelOf = (file: MapFile) => showAll && file.projectName ? nameOf(file.path) + " · " + file.projectName : nameOf(file.path);

  return (
    <div className="relative size-full file-map-screen">
      <Toolbar active="map" />
      <BrandLogo className="absolute top-[45px] left-[184px] h-[70px] w-[190px] object-contain" />
      <section className="file-map-board" aria-label="File map">
        <div className="file-map-filters" role="group" aria-label="Map filters">
          {([
            ["all", "All Files"],
            ...(showReview ? [["review", "Needs Review"] as const] : []),
            ...(showStrong ? [["strong", "Strong"] as const] : []),
          ] as const).map(([value, label]) => (
            <button className={filter === value ? "is-on" : ""} key={value} type="button" onClick={() => setFilter(value)}>{label}</button>
          ))}
          <label className="file-map-project">
            <span>Project</span>
            <select aria-label="Project" value={showAll ? "" : project?.id ?? ""} onChange={(event) => {
              const next = projects.find((item) => item.id === event.target.value);
              setShowAll(!next);
              onProjectChange(next ? { id: next.id, name: next.name } : null);
            }}>
              <option value="">All projects</option>
              {project && !projects.some((item) => item.id === project.id) && <option value={project.id}>{project.name || "Unnamed project"}</option>}
              {projects.map((item) => {
                const name = item.name || "Unnamed project";
                const duplicate = projects.filter((other) => (other.name || "Unnamed project") === name).length > 1;
                return <option key={item.id} value={item.id}>{duplicate ? name + " · " + item.id.slice(0, 8) : name}</option>;
              })}
            </select>
          </label>
        </div>
        {error && <p className="file-map-empty">{error}</p>}
        {!error && files.length === 0 && <p className="file-map-empty">No files in this view yet. A file appears after a check on it is passed.</p>}
        <svg className="file-map-svg" viewBox="0 0 720 600">
          <defs>
            <pattern id="file-stipple-pattern" width="5.6" height="5.6" patternUnits="userSpaceOnUse">
              <circle cx="1.15" cy="1.15" r="0.82" fill="white" />
            </pattern>
            <mask id="file-stipple" maskUnits="userSpaceOnUse" x="0" y="0" width="720" height="600">
              <rect width="720" height="600" fill="url(#file-stipple-pattern)" />
            </mask>
          </defs>
          {edges.map((edge) => {
            const from = points.get((edge.projectId ?? "") + "\0" + edge.fromPath);
            const to = points.get((edge.projectId ?? "") + "\0" + edge.toPath);
            if (!from || !to) return null;
            const active = current && (edge.projectId ?? "") === (current.projectId ?? "") && (edge.fromPath === current.path || edge.toPath === current.path);
            return <path key={(edge.projectId ?? "") + edge.fromPath + edge.toPath + edge.kind} d={bend(from.x, from.y, to.x, to.y)} className={active ? "is-active" : ""} />;
          })}
          {files.map((file) => {
            const point = points.get(fileKey(file));
            if (!point) return null;
            const hub = Math.hypot(point.x - 360, point.y - 300) < 8;
            const radius = hub ? 36 : 10 + file.score * 7;
            return (
              <g key={fileKey(file)} className={matches(file) ? "" : "is-dim"} onClick={() => setSelected(fileKey(file))}>
                {hub ? hubDots.map((dot) => (
                  <circle key={dot.x + "," + dot.y} cx={point.x + dot.x} cy={point.y + dot.y} r={dot.r} fill={dot.fill} />
                )) : (
                  <circle cx={point.x} cy={point.y} r={radius} mask="url(#file-stipple)" className={"file-map-node status-" + file.status} />
                )}
                {fileKey(file) === (current ? fileKey(current) : "") && (
                  <circle cx={point.x} cy={point.y} r={radius + (hub ? 8 : 5)} className="file-map-ring" />
                )}
              </g>
            );
          })}
          {files.map((file) => {
            const point = points.get(fileKey(file));
            if (!point) return null;
            const label = labelOf(file);
            const hub = Math.hypot(point.x - 360, point.y - 300) < 8;
            const radius = hub ? 36 : 10 + file.score * 7;
            const width = label.length * 7.2 + 12;
            const outside = point.x >= 360;
            const x = outside ? point.x + radius + 6 : point.x - radius - 6 - width;
            const y = point.y - 11;
            return (
              <g key={fileKey(file) + "-label"} className={"file-map-label" + (matches(file) ? "" : " is-dim")} onClick={() => setSelected(fileKey(file))}>
                <rect x={x} y={y} width={width} height={22} rx="6" />
                <text x={x + 6} y={point.y + 4}>{label}</text>
              </g>
            );
          })}
        </svg>
        <p className="file-map-legend"><span>Needs review</span><i /><span>Strong understanding</span></p>
      </section>
      <aside className="file-map-side">
        <section className="file-map-card" aria-label="Selected file">
          <h2>Selected File</h2>
          {current ? (
            <>
              <p className="file-map-selected-name">{nameOf(current.path)}</p>
              {current.projectName && <p className="file-map-weak">{current.projectName}</p>}
              {current.concept && <p className="file-map-weak">Weak point: {current.concept}</p>}
              <p className="file-map-score">{Math.round(current.score * 100)}% <span>{statusLabel(current)}</span></p>
              <p className="file-map-linked-label">Linked files</p>
              <p className="file-map-linked">{linked.length === 0 ? "None saved" : linked.map((edge) => nameOf(edge.fromPath === current.path ? edge.toPath : edge.fromPath)).join(" · ")}</p>
              {current.review && <button className="file-map-review" type="button" onClick={() => { if (current.review) void openReview(current.review); }}>Review this file</button>}
            </>
          ) : <p className="file-map-linked">Select a file on the map.</p>}
        </section>
        <section className="file-map-card file-map-list" aria-label="Functions due for review">
          <h2>Due functions</h2>
          {visibleDue.length === 0 && <p className="file-map-linked">Nothing is due.</p>}
          <ul className="file-map-due file-map-scroll">
            {visibleDue.map((card) => {
              const file = fileOf(card);
              const label = <>{card.topic} <small>{placeOf(card)}</small></>;
              const chosen = file !== undefined && current !== null && fileKey(current) === fileKey(file);
              return (
                <li key={card.cardId}>
                  {file ? (
                    <button className={chosen ? "is-on" : ""} type="button" title={card.filePath} onClick={() => { setFilter("all"); setSelected(fileKey(file)); }}>
                      {label}
                    </button>
                  ) : <span title={card.filePath}>{label}</span>}
                  <button className="file-map-review" type="button" onClick={() => { void openReview(card); }}>Review</button>
                </li>
              );
            })}
          </ul>
        </section>
        <section className="file-map-card file-map-list" aria-label="Review first">
          <h2>Review first</h2>
          {reviewFirst.length === 0 && <p className="file-map-linked">No checked files yet.</p>}
          <div className="file-map-scroll">
            {reviewFirst.map((file) => (
              <button key={fileKey(file)} type="button" onClick={() => { setFilter("all"); setSelected(fileKey(file)); }}>
                <span>{labelOf(file)}</span>
                <i style={{ width: Math.max(8, file.score * 92) }} />
                <strong>{Math.round(file.score * 100)}%</strong>
              </button>
            ))}
          </div>
        </section>
      </aside>
      <p className="file-map-hint" role="status">
        {opening && <>Opening in {opening.editor}. If nothing happens, switch to it and click <strong>Open</strong>.</>}
      </p>
    </div>
  );
}
