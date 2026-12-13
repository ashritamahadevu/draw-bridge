// Screenshot of an interview that is already asking a question.
import { build } from "esbuild";
import { createRequire } from "node:module";
import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const appDir = path.join(root, "desktop", "app");
const renderer = path.join(appDir, "build", "renderer");
const backup = path.join(appDir, "build", "renderer-prev");
const release = path.join(here, "out", "renderer-release");
const outDir = path.join(here, "out", "dashboard-pages");
const requireApp = createRequire(path.join(appDir, "package.json"));
const { _electron: electron } = requireApp("playwright");
const electronPath = requireApp("electron");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function licenseFile() {
  const pair = generateKeyPairSync("ed25519");
  const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKey = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  return { publicKey, privateKey };
}

async function startBackend(directory, token, publicKey, privateKey) {
  const bundle = path.join(directory, "backend.cjs");
  await build({
    entryPoints: [path.join(root, "desktop", "backend", "server.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: bundle,
    external: [],
  });
  const scenarios = path.join(directory, "scenarios.cjs");
  await build({
    entryPoints: [path.join(root, "src", "dashboard", "demoScenarios.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: scenarios,
  });
  const jwt = path.join(directory, "jwt.cjs");
  await build({
    entryPoints: [path.join(root, "src", "license", "jwt.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: jwt,
  });
  process.env.DRAWBRIDGE_LICENSE_PUBLIC_KEY = publicKey;
  const { startDashboardBackend } = createRequire(import.meta.url)(bundle);
  const { demoEvents } = createRequire(import.meta.url)(scenarios);
  const { signEntitlement: sign } = createRequire(import.meta.url)(jwt);
  const backend = await startDashboardBackend({
    databasePath: path.join(directory, "dashboard.sqlite"),
    token,
    port: 0,
    demoScenarios: false,
  });
  const events = demoEvents("strong")
    .filter((event) => event.type !== "settings.updated")
    .map((event) => ({ ...event, installationId: "screenshot" }));
  for (const event of events) {
    const response = await fetch(backend.endpoint + "/v1/events", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
    if (!response.ok) throw new Error("Could not store sample event: HTTP " + response.status);
  }
  const entitlement = sign(privateKey, {
    sub: "demo@drawbridge.local",
    features: ["interview"],
    exp: Math.floor(Date.now() / 1000) + 3600,
    typ: "entitlement",
  });
  await fs.writeFile(path.join(directory, "license.json"), JSON.stringify({
    token: entitlement,
    email: "demo@drawbridge.local",
  }));
  return backend;
}

async function main() {
  if (!existsSync(path.join(release, "index.html"))) throw new Error("Release renderer is missing");
  if (!existsSync(path.join(appDir, "build", "main.cjs"))) throw new Error("Desktop app is not built");
  await fs.mkdir(outDir, { recursive: true });
  if (existsSync(renderer)) await fs.rename(renderer, backup);
  await fs.cp(release, renderer, { recursive: true });
  const { publicKey, privateKey } = licenseFile();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-interview-"));
  const token = randomBytes(32).toString("hex");
  let backend;
  let app;
  try {
    backend = await startBackend(directory, token, publicKey, privateKey);
    const port = new URL(backend.endpoint).port;
    await fs.writeFile(path.join(directory, "pairing-token"), token);
    const env = { ...process.env, DRAWBRIDGE_DATA_DIR: directory, DRAWBRIDGE_PORT: port, DRAWBRIDGE_LICENSE_PUBLIC_KEY: publicKey };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ executablePath: electronPath, args: ["."], cwd: appDir, env, timeout: 40000 });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.getByRole("button", { name: "Home" }).waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: /Interview/ }).click();
    await page.getByRole("button", { name: "Start practice" }).waitFor({ timeout: 15000 });
    await page.getByLabel("Company").fill("Northwind");
    await page.getByLabel("Role").fill("New grad");
    await page.getByLabel("Focus").fill("How grades are recorded");
    await page.getByRole("button", { name: "Start practice" }).click();
    const answer = page.getByLabel("Answer");
    await answer.waitFor({ timeout: 20000 });
    await answer.fill("It records a grade by checking the course, then writing the result.");
    await sleep(400);
    await page.screenshot({ path: path.join(outDir, "interview-running.png") });
    console.log("[interview-shot] interview-running");
  } finally {
    if (app) await app.close().catch(() => {});
    if (backend) await backend.close().catch(() => {});
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    await fs.rm(renderer, { recursive: true, force: true }).catch(() => {});
    if (existsSync(backup)) await fs.rename(backup, renderer);
    delete process.env.DRAWBRIDGE_LICENSE_PUBLIC_KEY;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
