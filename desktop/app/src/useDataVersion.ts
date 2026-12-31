import { useEffect, useState } from "react";

const CHECK_MS = 2000;

/**
 * A number that goes up when the backend has saved something new. Screens read their data again when it does.
 * App keeps one for the whole window, so nothing saved while a screen is opening is missed.
 */
export function useDataVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let active = true;
    let checking = false;
    let seen: number | undefined;
    const check = async () => {
      if (checking || !window.drawbridge) return;
      checking = true;
      try {
        const status = await window.drawbridge.readStatus();
        const revision = status.ok ? status.data.revision : undefined;
        if (!active || revision === undefined) return;
        if (seen !== undefined && revision !== seen) setVersion(value => value + 1);
        seen = revision;
      } catch {
        // The next check tries again. Screens report an unavailable backend themselves.
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), CHECK_MS);
    // Timers slow down while the window is in the background.
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("focus", onFocus); };
  }, []);
  return version;
}
