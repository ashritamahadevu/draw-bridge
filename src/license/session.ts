import * as vscode from "vscode";
import { featuresFromToken, LICENSE_API, rememberToken, upgradeUrl, verificationKey } from "./entitlement";
import { readEntitlement } from "./jwt";

const TOKEN_KEY = "comprehensionGuard.licenseToken";
const REFRESH_KEY = "comprehensionGuard.licenseRefresh";

async function post(route: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(LICENSE_API.replace(/\/$/, "") + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const value = await response.json().catch(() => ({}));
  return { status: response.status, body: value && typeof value === "object" ? value as Record<string, unknown> : {} };
}

function trusted(token: unknown): token is string {
  return typeof token === "string" && readEntitlement(verificationKey(), token) !== null;
}

async function storeIssued(context: vscode.ExtensionContext, body: Record<string, unknown>): Promise<boolean> {
  if (!trusted(body.token)) return false;
  rememberToken(body.token);
  await context.secrets.store(TOKEN_KEY, body.token);
  if (typeof body.refreshToken === "string" && body.refreshToken) await context.secrets.store(REFRESH_KEY, body.refreshToken);
  return true;
}

export async function refreshLicense(context: vscode.ExtensionContext): Promise<void> {
  const token = await context.secrets.get(TOKEN_KEY);
  rememberToken(token ?? null);
  const refresh = await context.secrets.get(REFRESH_KEY);
  if (!refresh) return;
  try {
    const result = await post("/api/token", { refreshToken: refresh });
    if (result.status === 401 || result.status === 402 || result.status === 403) {
      rememberToken(null);
      await context.secrets.delete(TOKEN_KEY);
      await context.secrets.delete(REFRESH_KEY);
      return;
    }
    if (result.status === 200) await storeIssued(context, result.body);
  } catch {
    // Offline: the last signed token keeps its grace window.
  }
}

export async function signInToSubscription(context: vscode.ExtensionContext): Promise<void> {
  const email = await vscode.window.showInputBox({ prompt: "Email on your DrawBridge subscription", ignoreFocusOut: true });
  if (!email) return;
  let sent: { status: number; body: Record<string, unknown> };
  try { sent = await post("/api/signin", { email: email.trim() }); }
  catch {
    void vscode.window.showErrorMessage("Comprehension Guard: the license service is unavailable.");
    return;
  }
  if (sent.status !== 200) {
    const reason = typeof sent.body.error === "string" ? sent.body.error : "Could not send a sign-in code.";
    void vscode.window.showErrorMessage("Comprehension Guard: " + reason);
    return;
  }
  const code = await vscode.window.showInputBox({ prompt: "Sign-in code from that email", ignoreFocusOut: true });
  if (!code) return;
  const result = await post("/api/token", { email: email.trim(), code: code.trim() });
  if (result.status !== 200 || !await storeIssued(context, result.body)) {
    const reason = typeof result.body.error === "string" ? result.body.error : "That code did not activate Pro.";
    void vscode.window.showErrorMessage("Comprehension Guard: " + reason);
    return;
  }
  const features = featuresFromToken(String(result.body.token), verificationKey(), Date.now());
  void vscode.window.showInformationMessage(features.length
    ? "Comprehension Guard: DrawBridge Pro is active in this editor."
    : "Comprehension Guard: signed in, but that subscription is not active.");
}

export async function manageSubscription(): Promise<void> {
  const email = await vscode.window.showInputBox({ prompt: "Email on your DrawBridge subscription", ignoreFocusOut: true });
  if (!email) return;
  try {
    const result = await post("/api/portal", { email: email.trim() });
    const url = typeof result.body.url === "string" ? result.body.url : "";
    if (result.status !== 200 || !url.startsWith("https://")) {
      void vscode.window.showErrorMessage("Comprehension Guard: " + (typeof result.body.error === "string" ? result.body.error : "Could not open billing."));
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(url));
  } catch {
    void vscode.window.showErrorMessage("Comprehension Guard: the license service is unavailable.");
  }
}

export async function offerUpgrade(message: string): Promise<void> {
  const choice = await vscode.window.showWarningMessage(message, "Upgrade");
  if (choice === "Upgrade") await vscode.env.openExternal(vscode.Uri.parse(upgradeUrl()));
}
