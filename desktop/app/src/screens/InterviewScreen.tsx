import { useEffect, useState } from "react";
import BrandLogo from "../components/BrandLogo";
import Toolbar from "../components/Toolbar";
import type { InterviewKind, InterviewView, LicenseStatus, ProjectSummary } from "../../electron/contract";
import BillingPanel from "../components/BillingPanel";

export default function InterviewScreen() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectId, setProjectId] = useState("");
  const [company, setCompany] = useState("");
  const [role, setRole] = useState("");
  const [focus, setFocus] = useState("");
  const [kind, setKind] = useState<InterviewKind>("grill");
  const [minutes, setMinutes] = useState<10 | 20 | 30>(20);
  const [interview, setInterview] = useState<InterviewView | null>(null);
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [license, setLicense] = useState<LicenseStatus | null>(null);
  const allowed = !!license?.features.includes("interview");

  useEffect(() => {
    let active = true;
    void window.drawbridge?.readProjects().then((result) => {
      if (!active || !result.ok) return;
      setProjects(result.data.projects);
      setProjectId((current) => current || result.data.projects[0]?.id || "");
    });
    return () => { active = false; };
  }, []);

  async function start() {
    if (!window.drawbridge || !projectId) return;
    setBusy(true); setError("");
    const result = await window.drawbridge.startInterview({ projectId, company, role, focus, minutes, kind });
    setBusy(false);
    if (!result.ok) { setError(result.error); return; }
    setInterview(result.data.interview);
    setAnswer("");
  }

  async function submit() {
    if (!window.drawbridge || !interview) return;
    setBusy(true); setError("");
    const result = await window.drawbridge.answerInterview(interview.id, answer);
    setBusy(false);
    if (!result.ok) { setError(result.error); return; }
    setInterview(result.data.interview);
    setAnswer("");
  }

  const pending = interview?.pending;

  return (
    <div className="relative size-full">
      <Toolbar active={null} />
      <BrandLogo className="absolute top-[45px] left-[184px] h-[70px] w-[190px] object-contain" />
      <section className="live-panel" aria-labelledby="interview-heading">
        <header className="live-panel-heading">
          <h1 id="interview-heading">Interview</h1>
          <p>Tell DrawBridge the company, role, and what to focus on. The questions use your project. For a fuller session, ask your own agent to use DrawBridge.</p>
        </header>
        {error && <p className="live-hint" role="alert">{error}</p>}
        {!allowed && <BillingPanel onChange={setLicense} />}
        {allowed && !interview && (
          <form className="live-settings-form" onSubmit={(event) => { event.preventDefault(); void start(); }}>
            <label><span>Project</span>
              <select aria-label="Project" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                {projects.length === 0 && <option value="">No saved project yet</option>}
                {projects.map((project) => <option key={project.id} value={project.id}>{project.name || "Unnamed project"}</option>)}
              </select>
            </label>
            <label><span>Length</span>
              <select aria-label="Length" value={String(minutes)} onChange={(event) => setMinutes(Number(event.target.value) as 10 | 20 | 30)}>
                <option value="10">10 minutes</option>
                <option value="20">20 minutes</option>
                <option value="30">30 minutes</option>
              </select>
            </label>
            <label><span>Company</span>
              <input aria-label="Company" maxLength={80} value={company} onChange={(event) => setCompany(event.target.value)} />
            </label>
            <label><span>Role</span>
              <input aria-label="Role" maxLength={80} value={role} onChange={(event) => setRole(event.target.value)} placeholder="Internship, new grad, …" />
            </label>
            <label><span>Practice</span>
              <select aria-label="Practice" value={kind} onChange={(event) => setKind(event.target.value as InterviewKind)}>
                <option value="grill">Resume grill</option>
                <option value="design">Project design</option>
                <option value="behavioral">One story</option>
              </select>
            </label>
            <label><span>Focus</span>
              <input aria-label="Focus" maxLength={240} value={focus} onChange={(event) => setFocus(event.target.value)} placeholder="A topic, concept, or part of the project" />
            </label>
            <button className="live-button live-primary" type="submit" disabled={busy || !projectId}>{busy ? "Starting…" : "Start practice"}</button>
          </form>
        )}
        {interview && pending && (
          <article className="interview-question">
            <p className="live-eyebrow">{pending.title} · {interview.index} of {interview.total}</p>
            {(pending.topic || pending.concept) && <p className="interview-topic">{pending.topic || pending.concept}{pending.concept && pending.topic ? " · " + pending.concept : ""}</p>}
            <h2>{pending.question}</h2>
            <textarea aria-label="Answer" value={answer} onChange={(event) => setAnswer(event.target.value)} rows={8} />
            <button className="live-button live-primary" type="button" disabled={busy || !answer.trim()} onClick={() => void submit()}>{busy ? "Saving…" : "Submit answer"}</button>
          </article>
        )}
        {interview && !pending && <p className="live-hint">This practice session is finished.{interview.modelNote ? " " + interview.modelNote : ""}</p>}
        {interview && interview.checklist && interview.checklist.length > 0 && (
          <ul className="interview-feedback">
            {interview.checklist.map((item) => (
              <li key={item.id}><strong>{item.met ? "Covered" : "Missed"}</strong> {item.id.replace("-", " ")}</li>
            ))}
          </ul>
        )}
        {interview?.modelNote && pending && <p className="live-hint">{interview.modelNote}</p>}
        {interview && interview.stages.length > 0 && (
          <ul className="interview-feedback">
            {interview.stages.map((stage) => (
              <li key={stage.title + stage.topic}>
                <strong>{stage.title}{stage.topic ? " · " + stage.topic : ""}</strong>
                <p>{stage.feedback?.summary}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
