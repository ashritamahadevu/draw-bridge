import { useCallback, useEffect, useState } from "react";
import type { CSSProperties } from "react";
import GrowthScreen from "./screens/GrowthScreen";
import HistoryScreen from "./screens/HistoryScreen";
import ProjectsScreen from "./screens/ProjectsScreen";
import HomeScreen from "./screens/HomeScreen";
import SettingsScreen from "./screens/SettingsScreen";
import SetupScreen from "./screens/SetupScreen";
import type { ProjectSummary } from "../electron/contract";
import MapAllScreen from "./screens/MapAllScreen";
import InterviewScreen from "./screens/InterviewScreen";
import { useDataVersion } from "./useDataVersion";

type Screen = "home" | "history" | "growth" | "map" | "interview";
type UpdateStatus = { phase: "downloading" | "ready" | "error"; version: string | null; message: string | null };
type HomePanel = "home" | "projects";

function UpdateBanner({ status, onRestart }: { status: UpdateStatus; onRestart: () => void }) {
  const name = status.version ? `DrawBridge ${status.version}` : "DrawBridge";
  const text = status.phase === "downloading"
    ? `Downloading ${name}.`
    : status.phase === "ready"
      ? `${name} is ready.`
      : status.message || "Couldn't check for updates.";
  return (
    <div className="update-banner" role="status">
      <span>{text}</span>
      {status.phase === "ready" && (
        <button className="live-button live-primary" onClick={onRestart} type="button">Restart</button>
      )}
    </div>
  );
}

const navItems: Array<{ screen: Screen; label: string; top: number }> = [
  { screen: "home", label: "Home", top: 278 },
  { screen: "history", label: "History", top: 409 },
  { screen: "growth", label: "Growth", top: 541 },
  { screen: "map", label: "Map", top: 672 },
];

const toolbarOffsets: Record<Screen, number> = {
  home: 0,
  history: 131,
  growth: 263,
  map: 393,
  interview: 0,
};

export default function App() {
  const dataVersion = useDataVersion();
  const [screen, setScreen] = useState<Screen>("home");
  const [homePanel, setHomePanel] = useState<HomePanel>("home");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selectedProject, setSelectedProject] = useState<Pick<ProjectSummary, "id" | "name"> | null>(null);
  const [checkToOpen, setCheckToOpen] = useState<string | null>(null);
  const [checksExpanded, setChecksExpanded] = useState(false);
  const [toolbarMotion, setToolbarMotion] = useState({
    from: 0,
    to: 0,
    overshoot: 0,
    tailOffset: 0,
    active: false,
  });
  const [scale, setScale] = useState(1);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [interviewLocked, setInterviewLocked] = useState(true);
  const [setupOpen, setSetupOpen] = useState(true);
  const [setupChecked, setSetupChecked] = useState(false);

  useEffect(() => {
    const bridge = window.drawbridge;
    if (!bridge) return;
    let active = true;
    void bridge.readUpdateStatus().then(status => { if (active && status) setUpdate(status); });
    void bridge.readLicense().then(result => { if (active && result.ok) setInterviewLocked(!result.data.features.includes("interview")); });
    void bridge.readSetup().then(result => {
      if (!active) return;
      const setup = result.ok ? result.data.setup : null;
      setSetupOpen(!setup || (!setup.completed && !setup.skipped));
      setSetupChecked(true);
    }).catch(() => { if (active) setSetupChecked(true); });
    const stop = bridge.onUpdateStatus(status => { if (active) setUpdate(status); });
    return () => { active = false; stop(); };
  }, []);

  useEffect(() => {
    const fitCanvas = () => {
      setScale(Math.min(window.innerWidth / 1440, window.innerHeight / 1024));
    };
    fitCanvas();
    window.addEventListener("resize", fitCanvas);
    return () => window.removeEventListener("resize", fitCanvas);
  }, []);

  const showScreen = useCallback((destination: Screen) => {
    setScreen(destination);
  }, []);

  const navigateTo = useCallback(
    (destination: Screen) => {
      setSettingsOpen(false);
      setCheckToOpen(null);
      if (destination === "home") setHomePanel("home");
      if (destination === screen) return;
      if (destination === "interview" || screen === "interview") {
        setToolbarMotion((motion) => ({ ...motion, active: false }));
        showScreen(destination);
        return;
      }
      const from = toolbarOffsets[screen];
      const to = toolbarOffsets[destination];
      setToolbarMotion({
        from,
        to,
        overshoot: to + (to > from ? 7 : -7),
        tailOffset: to > from ? -20 : 20,
        active: true,
      });
      showScreen(destination);
    },
    [screen, showScreen],
  );

  return (
    <main className="drawbridge-viewport">
      <div className="drawbridge-backdrop" aria-hidden="true">
        <img className="drawbridge-bridge" src="./assets/home/0687b.svg" alt="" />
      </div>
      <div
        className={`drawbridge-canvas ${toolbarMotion.active ? "toolbar-liquid-active" : ""}`}
        style={
          {
            transform: `translate(-50%, -50%) scale(${scale})`,
            "--toolbar-from": `${toolbarMotion.from}px`,
            "--toolbar-to": `${toolbarMotion.to}px`,
            "--toolbar-overshoot": `${toolbarMotion.overshoot}px`,
            "--toolbar-tail-offset": `${toolbarMotion.tailOffset}px`,
          } as CSSProperties
        }
      >
        <div className="screen-transition" key={setupOpen ? "setup" : screen + (settingsOpen ? "-settings" : screen === "home" ? "-" + homePanel : "")}>
          {!setupChecked ? null : setupOpen ? <SetupScreen onDone={() => setSetupOpen(false)} /> : settingsOpen ? <SettingsScreen onBack={() => setSettingsOpen(false)} onSetup={() => setSetupOpen(true)} /> : screen === "home" ? homePanel === "projects" ? <ProjectsScreen
            dataVersion={dataVersion}
            onOpenProject={project => { setSelectedProject(project); navigateTo("history"); }}
            onOpenHistory={() => { setSelectedProject(null); navigateTo("history"); }}
          /> : <HomeScreen
            dataVersion={dataVersion}
            onOpenProjects={() => setHomePanel("projects")}
            onOpenCheck={eventId => { setSelectedProject(null); navigateTo("history"); setCheckToOpen(eventId); }}
          /> : screen === "history" ? <HistoryScreen
            key={selectedProject?.id ?? "all"}
            dataVersion={dataVersion}
            checkToOpen={checkToOpen}
            onCheckOpened={() => setCheckToOpen(null)}
            expanded={checksExpanded}
            onExpandedChange={setChecksExpanded}
            project={selectedProject}
            onProjectChange={setSelectedProject}
          /> : screen === "growth" ? <GrowthScreen dataVersion={dataVersion} /> : screen === "interview" ? <InterviewScreen /> : <MapAllScreen
            dataVersion={dataVersion}
            project={selectedProject}
            onProjectChange={setSelectedProject}
          />}
        </div>
        {!setupOpen && <div className="app-account">
          <button className="live-button" aria-current={screen === "interview" ? "page" : undefined} aria-label={interviewLocked ? "Interview, subscription required" : "Interview"} type="button" onClick={() => navigateTo("interview")}>Interview</button>
          <button aria-label="Settings" className="home-gear" type="button" onClick={() => setSettingsOpen(true)}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" d="M10.3 2.8h3.4l.4 2.1a6 6 0 0 1 1.6.9l2-1 2.4 2.4-1 2a6 6 0 0 1 .9 1.6l2.1.4v3.4l-2.1.4a6 6 0 0 1-.9 1.6l1 2-2.4 2.4-2-1a6 6 0 0 1-1.6.9l-.4 2.1h-3.4l-.4-2.1a6 6 0 0 1-1.6-.9l-2 1-2.4-2.4 1-2a6 6 0 0 1-.9-1.6l-2.1-.4V9.2l2.1-.4a6 6 0 0 1 .9-1.6l-1-2 2.4-2.4 2 1a6 6 0 0 1 1.6-.9l.4-2.1Z" />
              <circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
            </svg>
          </button>
          <div className="app-user">
            <img alt="" src="./assets/home/e05a2.svg" />
            <p><span>Welcome, </span><strong>user-31</strong></p>
          </div>
        </div>}
        {!setupOpen && <nav aria-label="DrawBridge">
          {navItems.map((item) => (
            <button
              aria-current={screen === item.screen ? "page" : undefined}
              aria-label={item.label}
              className="nav-hit-target interactive-control"
              key={item.screen}
              onClick={() => navigateTo(item.screen)}
              style={{ top: item.top }}
              type="button"
            />
          ))}
        </nav>}
      </div>
      {update && (
        <UpdateBanner
          onRestart={() => {
            void window.drawbridge?.installUpdate().then(result => {
              if (!result.ok) setUpdate({ phase: "error", version: update.version, message: result.error });
            });
          }}
          status={update}
        />
      )}
    </main>
  );
}
