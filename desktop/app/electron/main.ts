import { app, BrowserWindow, ipcMain, session, shell, type IpcMainInvokeEvent } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import { autoUpdater } from "electron-updater";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { DashboardClient } from "./client.js";
import type { UpdateStatus } from "./contract.js";
import { parseEditorScheme, parseRecallCardId, recallUri } from "../../../src/dashboard/recallLink.js";

const rendererPath = path.join(__dirname, "renderer", "index.html");
const rendererURL = pathToFileURL(rendererPath).href;
const updateCheckIntervalMs = 4 * 60 * 60 * 1000;
let window: BrowserWindow | null = null;
let latestUpdate: UpdateStatus | null = null;
const demoScenarios = false;
const client = DashboardClient.fromEnvironment({ demoScenarios });
let backendProcess: ChildProcess | null = null;

function backendScript(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, "dashboard-backend.cjs");
  return path.join(__dirname, "..", "..", "..", "dist", "dashboard-backend.cjs");
}

const CLI_LOGIN: Record<string, string> = {
  "claude-cli": "claude auth login",
  "cursor-cli": "agent login",
  "codex-cli": "codex login",
  "gemini-cli": "gemini auth login",
  "copilot-cli": "copilot auth login",
};

function openCliLogin(provider: string): { ok: true; data: null } | { ok: false; error: string } {
  const command = CLI_LOGIN[provider];
  if (!command) return { ok: false, error: "That provider does not use a CLI login." };
  try {
    if (process.platform === "win32") {
      spawn("cmd.exe", ["/c", "start", "DrawBridge sign-in", "powershell.exe", "-NoExit", "-Command", command], {
        detached: true, stdio: "ignore", windowsHide: false,
      }).unref();
    } else if (process.platform === "darwin") {
      spawn("osascript", ["-e", `tell application "Terminal" to do script "${command}"`], {
        detached: true, stdio: "ignore",
      }).unref();
    } else {
      spawn("x-terminal-emulator", ["-e", command], { detached: true, stdio: "ignore" }).unref();
    }
    return { ok: true, data: null };
  } catch {
    return { ok: false, error: "The sign-in terminal did not open." };
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function dashboardAnswers(port: number): Promise<boolean> {
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/v1/status", { signal: AbortSignal.timeout(800) });
    return response.status === 401 || response.status === 200;
  } catch {
    return false;
  }
}

async function freePort(start: number): Promise<number> {
  for (let port = start; port < start + 20; port++) {
    if (!(await portOpen(port))) return port;
  }
  return start;
}

async function ensureBackend(): Promise<void> {
  const preferred = Number(process.env.DRAWBRIDGE_PORT ?? 43821);
  if (!Number.isInteger(preferred) || preferred < 1 || preferred > 65535) return;
  if (await dashboardAnswers(preferred)) return;
  const port = await freePort(preferred);
  const script = backendScript();
  if (!fs.existsSync(script)) return;
  backendProcess = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      DRAWBRIDGE_PORT: String(port),
      DRAWBRIDGE_DEMO_SCENARIOS: "",
    },
    stdio: "ignore",
    windowsHide: true,
  });
  backendProcess.on("exit", () => { backendProcess = null; });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !(await portOpen(port))) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function externalUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const host = url.hostname;
    const allowed = host === "drawbrdge.com" || host === "checkout.stripe.com" || host === "billing.stripe.com" || host.endsWith(".stripe.com");
    return url.protocol === "https:" && allowed ? url.toString() : null;
  } catch {
    return null;
  }
}

function trusted(event: IpcMainInvokeEvent): boolean {
  return !!window && event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame && event.senderFrame.url === rendererURL;
}

function sendUpdate(status: UpdateStatus) {
  latestUpdate = status;
  if (window && !window.isDestroyed()) window.webContents.send("app:update-status", status);
}

function checkForUpdates() {
  void autoUpdater.checkForUpdates().catch(() => {
    // The error event already reports the failure to the window.
  });
}

function startUpdates() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = console;
  autoUpdater.on("update-available", info => {
    sendUpdate({ phase: "downloading", version: info.version, message: null });
  });
  autoUpdater.on("update-downloaded", info => {
    sendUpdate({ phase: "ready", version: info.version, message: null });
  });
  autoUpdater.on("error", error => {
    sendUpdate({ phase: "error", version: latestUpdate?.version ?? null, message: error.message || "Update check failed." });
  });
  checkForUpdates();
  const timer = setInterval(checkForUpdates, updateCheckIntervalMs);
  app.on("before-quit", () => clearInterval(timer));
}

function createWindow() {
  window = new BrowserWindow({
    width: 1440, height: 1024, minWidth: 960, minHeight: 720,
    backgroundColor: "#0a0a0a", title: "DrawBridge", autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: demoScenarios ? ["--drawbridge-demo-scenarios"] : [],
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      webviewTag: false,
    },
  });
  window.setMenu(null);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.on("will-attach-webview", event => event.preventDefault());
  window.webContents.on("did-finish-load", () => { if (latestUpdate) sendUpdate(latestUpdate); });
  window.on("closed", () => { window = null; });
  void window.loadFile(rendererPath);
}

function focusWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.focus();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => focusWindow());
  void app.whenReady().then(async () => {
    await ensureBackend();
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    ipcMain.handle("dashboard:home", event =>
      trusted(event) ? client.readHome() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:projects", event =>
      trusted(event) ? client.readProjects() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:history", (event, pagination: unknown) =>
      trusted(event) ? client.readHistory(pagination) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:commits", (event, projectId: unknown) =>
      trusted(event) && (projectId === undefined || typeof projectId === "string") ? client.readCommits(projectId) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:status", event =>
      trusted(event) ? client.readStatus() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:rank", event =>
      trusted(event) ? client.readRank() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:due", event =>
      trusted(event) ? client.readDue() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:growth", (event, days: unknown) =>
      trusted(event) && (days === "7" || days === "30" || days === "all") ? client.readGrowth(days) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:map", (event, projectId: unknown) =>
      trusted(event) && (projectId === undefined || typeof projectId === "string") ? client.readMap(projectId) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:interview-prep", (event, projectId: unknown) =>
      trusted(event) && typeof projectId === "string" ? client.readInterviewPrep(projectId) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:interviews", event =>
      trusted(event) ? client.readInterviews() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:interview", (event, id: unknown) =>
      trusted(event) && typeof id === "string" ? client.readInterview(id) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:interview-start", (event, body: unknown) =>
      trusted(event) ? client.startInterview(body as never) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:interview-answer", (event, body: unknown) => {
      const answer = body as { id?: unknown; answer?: unknown };
      return trusted(event) && typeof answer?.id === "string" && typeof answer.answer === "string"
        ? client.answerInterview(answer.id, answer.answer)
        : { ok: false, error: "Untrusted dashboard request." };
    });
    ipcMain.handle("dashboard:settings", event =>
      trusted(event) ? client.readSettings() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:settings-write", (event, body: unknown) =>
      trusted(event) ? client.writeSettings(body as never) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:setup", event =>
      trusted(event) ? client.readSetup() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:setup-write", (event, body: unknown) =>
      trusted(event) ? client.writeSetup(body) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:setup-key", (event, body: unknown) =>
      trusted(event) ? client.writeSetupKey(body) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:setup-cli", (event, provider: unknown) =>
      trusted(event) && typeof provider === "string" ? client.probeCli(provider) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:setup-ollama", event =>
      trusted(event) ? client.probeOllama() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:setup-hooks", event =>
      trusted(event) ? client.installHooks() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:setup-cli-login", (event, provider: unknown) => {
      if (!trusted(event) || typeof provider !== "string") return { ok: false, error: "Untrusted dashboard request." };
      return openCliLogin(provider);
    });
    ipcMain.handle("dashboard:license", event =>
      trusted(event) ? client.readLicense() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:license-refresh", event =>
      trusted(event) ? client.refreshLicense() : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:license-signin", (event, email: unknown) =>
      trusted(event) && typeof email === "string" ? client.licenseSignIn(email) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:license-activate", (event, body: unknown) =>
      trusted(event) ? client.licenseActivate(body as never) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:license-checkout", (event, email: unknown) =>
      trusted(event) && typeof email === "string" ? client.licenseCheckout(email) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("dashboard:license-portal", (event, email: unknown) =>
      trusted(event) && typeof email === "string" ? client.licensePortal(email) : { ok: false, error: "Untrusted dashboard request." });
    ipcMain.handle("app:open-external", (event, url: unknown) => {
      if (!trusted(event)) return { ok: false, error: "Untrusted dashboard request." };
      const safe = externalUrl(url);
      if (!safe) return { ok: false, error: "That page can't be opened." };
      return shell.openExternal(safe).then(() => ({ ok: true, data: null }), () => ({ ok: false, error: "Couldn't open the browser." }));
    });
    if (demoScenarios) {
      ipcMain.handle("dashboard:demo-scenario", (event, name: unknown) =>
        trusted(event) && typeof name === "string" ? client.loadScenario(name) : { ok: false, error: "Untrusted dashboard request." });
      ipcMain.handle("dashboard:demo-scenario-read", event =>
        trusted(event) ? client.readScenario() : { ok: false, error: "Untrusted dashboard request." });
    }
    ipcMain.handle("app:update-status", event => trusted(event) ? latestUpdate : null);
    ipcMain.handle("app:open-recall", (event, cardId: unknown, editor: unknown) => {
      if (!trusted(event)) return { ok: false, error: "Untrusted dashboard request." };
      const safe = parseRecallCardId(cardId);
      if (!safe) return { ok: false, error: "That review cannot be opened." };
      // Each editor keeps its own cards, so open the one that saved this card.
      return shell.openExternal(recallUri(safe, parseEditorScheme(editor) ?? "vscode"))
        .then(() => ({ ok: true, data: null }))
        .catch(() => ({ ok: false, error: "The editor did not open." }));
    });
    ipcMain.handle("app:install-update", event => {
      if (!trusted(event)) return { ok: false, error: "Untrusted dashboard request." };
      if (!app.isPackaged) return { ok: false, error: "Updates run in the installed app." };
      autoUpdater.quitAndInstall(false, true);
      return { ok: true, data: null };
    });
    createWindow();
    startUpdates();
    app.on("activate", () => { if (!window) createWindow(); });
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.on("before-quit", () => { backendProcess?.kill(); });
}
