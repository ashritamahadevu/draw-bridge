import { useEffect, useState } from "react";
import BrandLogo from "../components/BrandLogo";
import type { SetupRecord, SetupStatus } from "../../electron/contract";

const PROVIDERS = ["openai", "anthropic", "gemini", "ollama", "claude-cli", "cursor-cli", "codex-cli", "gemini-cli", "copilot-cli"];
const KEY_PROVIDERS = new Set(["openai", "anthropic", "gemini"]);
const CLI_PROVIDERS = new Set(["claude-cli", "cursor-cli", "codex-cli", "gemini-cli", "copilot-cli"]);

function blankSetup(): SetupRecord {
  return {
    updatedAt: Date.now(), completed: false, skipped: false, installHooks: true,
    enabled: true, charThreshold: 200, minAnswerLength: 15, provider: "claude-cli", model: "",
    gradingMode: "free-text", nonCriticalPassFraction: 0.5, maxFollowups: 3, checkPreset: "standard",
    preferredLanguage: "", strictness: "standard", examDate: "", interviewDate: "",
  };
}

export default function SetupScreen({ onDone }: { onDone: () => void }) {
  const [draft, setDraft] = useState<SetupRecord>(blankSetup);
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [cliDetail, setCliDetail] = useState("");
  const [ollamaDetail, setOllamaDetail] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    void window.drawbridge?.readSetup().then((result) => {
      if (!result.ok) { setError(result.error); return; }
      setStatus(result.data);
      if (result.data.setup) setDraft({ ...blankSetup(), ...result.data.setup });
    });
  }, []);

  useEffect(() => {
    if (CLI_PROVIDERS.has(draft.provider)) {
      void window.drawbridge?.probeCli(draft.provider).then((result) => {
        setCliDetail(result.ok ? result.data.detail : result.error);
      });
    } else {
      setCliDetail("");
    }
    if (draft.provider === "ollama") {
      void window.drawbridge?.probeOllama().then((result) => {
        setOllamaDetail(result.ok ? result.data.detail : result.error);
      });
    } else {
      setOllamaDetail("");
    }
  }, [draft.provider]);

  async function save(completed: boolean, skipped: boolean) {
    if (!window.drawbridge) return;
    setError(""); setMessage("");
    if (KEY_PROVIDERS.has(draft.provider) && apiKey.trim()) {
      const saved = await window.drawbridge.writeSetupKey({ provider: draft.provider, key: apiKey.trim() });
      if (!saved.ok) { setError(saved.error); return; }
      setApiKey("");
      setStatus((current) => current ? { ...current, keys: saved.data.keys } : current);
    }
    const result = await window.drawbridge.writeSetup({ ...draft, completed, skipped, updatedAt: Date.now() });
    if (!result.ok) { setError(result.error); return; }
    setDraft(result.data.setup);
    setMessage(completed || skipped ? "Saved. Open the VS Code extension next; it will pick this up." : "Saved.");
    if (completed || skipped) onDone();
  }

  const keySaved = KEY_PROVIDERS.has(draft.provider) && !!status?.keys[draft.provider as "openai" | "anthropic" | "gemini"];

  return (
    <div className="relative size-full live-settings">
      <BrandLogo className="absolute top-[45px] left-[184px] h-[70px] w-[190px] object-contain" />
      <section className="live-panel" aria-labelledby="setup-heading">
        <header className="live-panel-heading">
          <h1 id="setup-heading">Set up DrawBridge</h1>
          <p>Save this before you open the extension. The dashboard keeps the choices on this computer, and VS Code picks them up after the extension is installed.</p>
        </header>
        {error && <p className="live-hint" role="alert">{error}</p>}
        <form className="live-settings-form" onSubmit={(event) => { event.preventDefault(); void save(true, false); }}>
          <label>
            <span>Provider</span>
            <select value={draft.provider} onChange={(event) => setDraft({ ...draft, provider: event.target.value })}>
              {PROVIDERS.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
            </select>
          </label>
          <label>
            <span>Model</span>
            <input value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })} />
          </label>
          {KEY_PROVIDERS.has(draft.provider) && (
            <label>
              <span>API key {keySaved ? "(saved)" : ""}</span>
              <input type="password" value={apiKey} autoComplete="off" onChange={(event) => setApiKey(event.target.value)} placeholder={keySaved ? "Key saved" : "Paste the API key"} />
            </label>
          )}
          {draft.provider === "ollama" && <p className="live-hint">{ollamaDetail || "Checking Ollama…"}</p>}
          {CLI_PROVIDERS.has(draft.provider) && (
            <div>
              <p className="live-hint">{cliDetail || "Checking the CLI…"}</p>
              <button className="live-button" type="button" onClick={() => {
                void window.drawbridge?.openCliLogin(draft.provider).then((result) => {
                  if (!result.ok) setError(result.error);
                  else setMessage("Finish signing in in the terminal, then check again.");
                });
              }}>Open sign-in terminal</button>
              <button className="live-button" type="button" onClick={() => {
                void window.drawbridge?.probeCli(draft.provider).then((result) => {
                  setCliDetail(result.ok ? result.data.detail : result.error);
                });
              }}>Check again</button>
            </div>
          )}
          <label>
            <span>Check preset</span>
            <select value={draft.checkPreset} onChange={(event) => setDraft({ ...draft, checkPreset: event.target.value })}>
              <option value="quick">quick</option>
              <option value="standard">standard</option>
              <option value="deep">deep</option>
            </select>
          </label>
          <label>
            <span>Strictness</span>
            <select value={draft.strictness} onChange={(event) => setDraft({ ...draft, strictness: event.target.value })}>
              <option value="lenient">lenient</option>
              <option value="standard">standard</option>
              <option value="strict">strict</option>
            </select>
          </label>
          <label>
            <span>Preferred language</span>
            <input value={draft.preferredLanguage} onChange={(event) => setDraft({ ...draft, preferredLanguage: event.target.value })} />
          </label>
          <label>
            <span>Install agent hooks</span>
            <select value={draft.installHooks ? "true" : "false"} onChange={(event) => setDraft({ ...draft, installHooks: event.target.value === "true" })}>
              <option value="true">Yes</option>
              <option value="false">Not now</option>
            </select>
          </label>
          <p className="live-hint">{status?.hooksInstalled ? "Agent hooks are installed." : "Agent hooks are not installed yet."}</p>
          <button className="live-button live-primary" type="submit">Finish setup</button>
          <button className="live-button" type="button" onClick={() => void save(false, true)}>Skip for now</button>
          {message && <p className="live-hint">{message}</p>}
        </form>
      </section>
    </div>
  );
}
