// Screenshots of the release dashboard: no scenario selector.
// Uses an isolated backend filled with the Strong sample as ordinary saved data.
import { build } from "esbuild";
import { createRequire } from "node:module";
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

async function startBackend(directory, token) {
  const bundle = path.join(directory, "backend.cjs");
  await build({
    entryPoints: [path.join(appDir, "..", "backend", "server.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: bundle,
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
  const { startDashboardBackend } = createRequire(import.meta.url)(bundle);
  const { demoEvents } = createRequire(import.meta.url)(scenarios);
  const backend = await startDashboardBackend({
    databasePath: path.join(directory, "dashboard.sqlite"),
    token,
    port: 0,
    demoScenarios: false,
  });
  const events = demoEvents("strong").map((event) => ({ ...event, installationId: "screenshot" }));
  for (const event of events) {
    const response = await fetch(backend.endpoint + "/v1/events", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
    if (!response.ok) throw new Error("Could not store sample event: HTTP " + response.status);
  }
  return backend;
}

async function shot(page, name) {
  await sleep(700);
  const selector = await page.locator(".scenario-switch").count();
  if (selector) throw new Error("The scenario selector is on screen");
  await page.screenshot({ path: path.join(outDir, name + ".png") });
  console.log("[dashboard-pages] " + name);
}

async function click(page, name) {
  const button = page.getByRole("button", { name, exact: true });
  await button.first().click();
  await sleep(400);
}

async function main() {
  if (!existsSync(path.join(release, "index.html"))) throw new Error("Release renderer is missing");
  if (!existsSync(path.join(appDir, "build", "main.cjs"))) throw new Error("Desktop app is not built");
  await fs.mkdir(outDir, { recursive: true });
  if (existsSync(renderer)) await fs.rename(renderer, backup);
  await fs.cp(release, renderer, { recursive: true });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-pages-"));
  const token = randomBytes(32).toString("hex");
  let backend;
  let app;
  try {
    backend = await startBackend(directory, token);
    const port = new URL(backend.endpoint).port;
    await fs.writeFile(path.join(directory, "pairing-token"), token);
    const env = { ...process.env, DRAWBRIDGE_DATA_DIR: directory, DRAWBRIDGE_PORT: port };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ executablePath: electronPath, args: ["."], cwd: appDir, env, timeout: 40000 });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.getByRole("button", { name: "Home" }).waitFor({ timeout: 15000 });
    await shot(page, "home");
    await click(page, "Projects");
    await shot(page, "projects");
    await click(page, "Home");
    await click(page, "History");
    await shot(page, "history");
    await click(page, "Growth");
    await shot(page, "growth");
    await click(page, "Map");
    await shot(page, "map");
    await click(page, "Interview");
    await shot(page, "interview");
    await click(page, "Settings");
    await page.setViewportSize({ width: 1440, height: 1600 });
    await shot(page, "settings");
  } finally {
    if (app) await app.close().catch(() => {});
    if (backend) await backend.close().catch(() => {});
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    await fs.rm(renderer, { recursive: true, force: true }).catch(() => {});
    if (existsSync(backup)) await fs.rename(backup, renderer);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
