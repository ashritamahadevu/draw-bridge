import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { randomBytes } from "node:crypto";
import { startDashboardBackend } from "./server";

async function main() {
  const directory = path.resolve(process.env.DRAWBRIDGE_DATA_DIR ?? path.join(os.homedir(), ".drawbridge"));
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(directory, "pairing-token");
  let token: string;
  try { token = (await fs.readFile(tokenPath, "utf8")).trim(); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    token = randomBytes(32).toString("hex");
    await fs.writeFile(tokenPath, token, { mode: 0o600, flag: "wx" });
  }
  const preferred = Number(process.env.DRAWBRIDGE_PORT ?? 43821);
  if (!Number.isInteger(preferred) || preferred < 1 || preferred > 65535) throw new Error("Invalid DRAWBRIDGE_PORT");
  const backend = await startOnPort(path.join(directory, "dashboard.sqlite"), token, preferred, process.env.DRAWBRIDGE_PORT !== undefined);
  const boundPort = new URL(backend.endpoint).port;
  await fs.writeFile(path.join(directory, "backend-port"), boundPort, { mode: 0o600 });
  console.log("Dashboard backend: " + backend.endpoint);
  console.log("Pairing token file: " + tokenPath);
  console.log("The extension connects to this backend on its own.");
  let closing = false;
  const stop = () => { if (!closing) { closing = true; void backend.close().catch(() => { process.exitCode = 1; }); } };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
async function startOnPort(databasePath: string, token: string, preferred: number, fixed: boolean) {
  const last = fixed ? preferred : Math.min(65535, preferred + 19);
  let lastError: unknown;
  for (let port = preferred; port <= last; port++) {
    try {
      return await startDashboardBackend({
        databasePath, token, port,
        demoScenarios: process.env.DRAWBRIDGE_DEMO_SCENARIOS === "1",
      });
    } catch (e) {
      lastError = e;
      const busy = e instanceof Error && "code" in e && (e as NodeJS.ErrnoException).code === "EADDRINUSE";
      if (!busy || fixed) throw e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Could not start dashboard");
}

void main().catch(e => { console.error(e instanceof Error ? e.message : "Could not start dashboard"); process.exitCode = 1; });
