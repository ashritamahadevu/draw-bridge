import { useEffect, useState } from "react";
import type { LicenseStatus } from "../../electron/contract";

export default function BillingPanel({ onChange }: { onChange?: (status: LicenseStatus | null) => void }) {
  const [status, setStatus] = useState<LicenseStatus | null>(null);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void (async () => {
      const bridge = window.drawbridge;
      if (!bridge) return;
      const refreshed = await bridge.refreshLicense();
      const result = refreshed.ok ? refreshed : await bridge.readLicense();
      if (!active || !result.ok) return;
      setStatus(result.data);
      setEmail((current) => current || result.data.email);
      onChange?.(result.data);
    })();
    return () => { active = false; };
  }, [onChange]);

  async function open(url: string) {
    const opened = await window.drawbridge?.openExternal(url);
    if (opened && !opened.ok) setError(opened.error);
  }

  async function checkout() {
    setError(""); setMessage("");
    const result = await window.drawbridge?.licenseCheckout(email.trim());
    if (!result) return;
    if (!result.ok) { setError(result.error); return; }
    await open(result.data.url);
    setMessage("Checkout is open in the browser. After it finishes, paste the session id here, or request a sign-in code.");
  }

  async function sendCode() {
    setError(""); setMessage("");
    const result = await window.drawbridge?.licenseSignIn(email.trim());
    if (!result) return;
    if (!result.ok) { setError(result.error); return; }
    setMessage("Sign-in code sent. Check that email.");
  }

  async function activate() {
    setError(""); setMessage("");
    const value = code.trim();
    const body = value.startsWith("cs_") ? { sessionId: value, email: email.trim() } : { email: email.trim(), code: value };
    const result = await window.drawbridge?.licenseActivate(body);
    if (!result) return;
    if (!result.ok) { setError(result.error); return; }
    setStatus(result.data);
    onChange?.(result.data);
    setMessage(result.data.features.length ? "DrawBridge Pro is active on this computer." : "That account does not have an active subscription.");
  }

  async function portal() {
    setError(""); setMessage("");
    const result = await window.drawbridge?.licensePortal(email.trim());
    if (!result) return;
    if (!result.ok) { setError(result.error); return; }
    await open(result.data.url);
  }

  const pro = !!status?.features.length;

  return (
    <form className="live-settings-form" onSubmit={(event) => { event.preventDefault(); void activate(); }}>
      <p className="live-hint">{pro ? "DrawBridge Pro is active on this computer." : "Interview prep and strictness levels need DrawBridge Pro. Questions still run on this computer."}</p>
      <label>
        <span>Email</span>
        <input aria-label="Billing email" value={email} onChange={(event) => setEmail(event.target.value)} />
      </label>
      <label>
        <span>Sign-in code or session id</span>
        <input aria-label="Sign-in code" value={code} onChange={(event) => setCode(event.target.value)} />
      </label>
      <button className="live-button" type="button" onClick={() => { void checkout(); }}>Upgrade</button>
      <button className="live-button" type="button" onClick={() => { void sendCode(); }}>Email a sign-in code</button>
      <button className="live-button live-primary" type="submit">Activate</button>
      <button className="live-button" type="button" onClick={() => { void portal(); }}>Manage subscription</button>
      {message && <p className="live-hint">{message}</p>}
      {error && <p className="live-hint" role="alert">{error}</p>}
    </form>
  );
}
