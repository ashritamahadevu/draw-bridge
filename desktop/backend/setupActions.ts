import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  claudeHooksConfigured,
  guardDirectory,
  parseConfigText,
  planHookInstall,
  type ConfigInput,
} from "../../src/agentProtocol";

const CLI_COMMAND: Record<string, string> = {
  "claude-cli": "claude",
  "cursor-cli": "agent",
  "codex-cli": "codex",
  "gemini-cli": "gemini",
  "copilot-cli": "copilot",
};

const LOGIN_COMMAND: Record<string, string> = {
  "claude-cli": "claude auth login",
  "cursor-cli": "agent login",
  "codex-cli": "codex login",
  "gemini-cli": "gemini auth login",
  "copilot-cli": "copilot auth login",
};

const STATUS_ARGS: Record<string, string[]> = {
  "claude-cli": ["auth", "status"],
  "codex-cli": ["login", "status"],
};

export function cliLoginCommand(provider: string): string | null {
  return LOGIN_COMMAND[provider] ?? null;
}

function commandExists(command: string): boolean {
  const lookup = process.platform === "win32" ? "where.exe" : "which";
  const result = spawnSync(lookup, [command], { encoding: "utf8", windowsHide: true });
  return result.status === 0 && result.stdout.trim().length > 0;
}

export function probeCli(provider: string): { installed: boolean; signedIn: boolean; detail: string; loginCommand: string | null } {
  const command = CLI_COMMAND[provider];
  const loginCommand = cliLoginCommand(provider);
  if (!command) return { installed: false, signedIn: false, detail: "That provider is not a CLI.", loginCommand: null };
  if (!commandExists(command)) {
    return { installed: false, signedIn: false, detail: command + " is not installed.", loginCommand };
  }
  const statusArgs = STATUS_ARGS[provider];
  if (!statusArgs) {
    return { installed: true, signedIn: false, detail: command + " is installed. Sign in if this CLI asks for it.", loginCommand };
  }
  const result = spawnSync(command, statusArgs, { encoding: "utf8", windowsHide: true, timeout: 8000, shell: process.platform === "win32" });
  const detail = ((result.stdout || "") + " " + (result.stderr || "")).replace(/\s+/g, " ").trim().slice(0, 240);
  if (provider === "claude-cli") {
    try {
      const parsed = JSON.parse(result.stdout || "{}") as { loggedIn?: unknown };
      return { installed: true, signedIn: parsed.loggedIn === true, detail: parsed.loggedIn === true ? "Signed in." : "Not signed in.", loginCommand };
    } catch {
      // Fall through to the text check.
    }
  }
  const signedIn = result.status === 0 && !/not logged in|not signed in|logged out|unauthenticated/i.test(detail);
  return { installed: true, signedIn, detail: detail || (signedIn ? "Signed in." : "Not signed in."), loginCommand };
}

export async function probeOllama(): Promise<{ ready: boolean; detail: string }> {
  try {
    const response = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return { ready: false, detail: "Ollama answered with HTTP " + response.status + "." };
    return { ready: true, detail: "Ollama is running." };
  } catch {
    return { ready: false, detail: "Ollama is not running on this computer." };
  }
}

function readConfig(filePath: string): ConfigInput {
  let text: string;
  try { text = fs.readFileSync(filePath, "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", reason: err instanceof Error ? err.message : "unreadable" };
  }
  if (!text.trim()) return { kind: "missing" };
  const parsed = parseConfigText(text);
  if (!parsed.ok) return { kind: "invalid", reason: parsed.reason };
  return { kind: "ok", value: parsed.value };
}

function resolveNodeBinary(): string {
  try {
    const command = process.platform === "win32" ? "where.exe" : "which";
    const out = execFileSync(command, ["node"], { encoding: "utf8" });
    const first = out.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
    if (first) return first;
  } catch {
    // Fall through.
  }
  return "node";
}

export function hookDirectory(): string {
  const candidates = [
    path.join(__dirname, "hook"),
    path.join(__dirname, "..", "..", "hook"),
    path.join(process.cwd(), "hook"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "notify.js"))) return candidate;
  }
  return candidates[0];
}

export function hooksInstalled(home = os.homedir()): boolean {
  const dir = guardDirectory(home);
  const scripts = fs.existsSync(path.join(dir, "notify.js")) && fs.existsSync(path.join(dir, "pause.js"));
  const claude = readConfig(path.join(home, ".claude", "settings.json"));
  return scripts && claude.kind === "ok" && claudeHooksConfigured(claude.value);
}

export function installHooks(home = os.homedir()): { ok: boolean; detail: string } {
  const hooks = hookDirectory();
  let scriptSource: string;
  try { scriptSource = fs.readFileSync(path.join(hooks, "notify.js"), "utf8"); }
  catch { return { ok: false, detail: "Hook scripts are missing from this dashboard install." }; }
  let pauseSource: string | undefined;
  try { pauseSource = fs.readFileSync(path.join(hooks, "pause.js"), "utf8"); } catch { pauseSource = undefined; }
  let skillSource: string | undefined;
  try { skillSource = fs.readFileSync(path.join(hooks, "drawbridge-dogfood", "SKILL.md"), "utf8"); } catch { skillSource = undefined; }
  const plan = planHookInstall({
    homeDir: home,
    nodePath: resolveNodeBinary(),
    scriptSource,
    pauseSource,
    skillSource,
    claude: readConfig(path.join(home, ".claude", "settings.json")),
    codex: readConfig(path.join(home, ".codex", "hooks.json")),
    cursor: readConfig(path.join(home, ".cursor", "hooks.json")),
    gemini: readConfig(path.join(home, ".gemini", "settings.json")),
    copilot: readConfig(path.join(home, ".copilot", "hooks", "comprehension-guard.json")),
    droid: readConfig(path.join(home, ".factory", "hooks.json")),
    goose: readConfig(path.join(home, ".agents", "plugins", "comprehension-guard", "hooks", "hooks.json")),
    antigravity: readConfig(path.join(home, ".gemini", "config", "hooks.json")),
  });
  for (const write of plan.writes) {
    fs.mkdirSync(path.dirname(write.path), { recursive: true });
    fs.writeFileSync(write.path, write.contents, { mode: 0o600 });
  }
  const parts = [];
  if (plan.installed.length) parts.push("Installed hooks for " + plan.installed.join(", ") + ".");
  if (plan.unchanged.length) parts.push("Already set up: " + plan.unchanged.join(", ") + ".");
  if (plan.errors.length) parts.push(plan.errors.join(" "));
  return { ok: plan.errors.length === 0, detail: parts.join(" ") || "Hooks installed." };
}
