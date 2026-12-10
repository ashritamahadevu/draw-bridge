import * as fs from "node:fs";
import * as path from "node:path";
import { featuresFromToken, upgradeUrl, verificationKey } from "../../src/license/entitlement";
import { readEntitlement as verifyToken } from "../../src/license/jwt";

export type LicenseFile = { token?: string; refreshToken?: string; email?: string };
export type LicenseStatus = { email: string; features: string[]; entitled: boolean; upgradeUrl: string };

function licensePath(dataDir: string): string {
  return path.join(dataDir, "license.json");
}

export function readLicenseFile(dataDir: string): LicenseFile | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(licensePath(dataDir), "utf8")) as LicenseFile;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeLicenseFile(dataDir: string, file: LicenseFile): void {
  fs.writeFileSync(licensePath(dataDir), JSON.stringify(file), { mode: 0o600 });
}

export function licenseStatus(dataDir: string, now = Date.now()): LicenseStatus {
  const file = readLicenseFile(dataDir);
  const features = featuresFromToken(file?.token, verificationKey(), now);
  return { email: file?.email || "", features, entitled: features.includes("interview"), upgradeUrl: upgradeUrl() };
}

export function hasFeature(dataDir: string, name: string, now = Date.now()): boolean {
  return featuresFromToken(readLicenseFile(dataDir)?.token, verificationKey(), now).includes(name);
}

function api(): string {
  return upgradeUrl();
}

async function postLicense(route: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const response = await fetch(api() + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const value = await response.json().catch(() => ({}));
    const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
    return { status: response.status, body: record };
  } catch {
    return { status: 502, body: { error: "The license service is unavailable." } };
  }
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function trusted(token: unknown): token is string {
  return typeof token === "string" && verifyToken(verificationKey(), token) !== null;
}

function saveIssued(dataDir: string, body: Record<string, unknown>, fallbackEmail: string): boolean {
  if (!trusted(body.token)) return false;
  const email = typeof body.email === "string" && body.email ? body.email : fallbackEmail;
  const refreshToken = typeof body.refreshToken === "string" ? body.refreshToken : readLicenseFile(dataDir)?.refreshToken;
  writeLicenseFile(dataDir, { token: body.token, refreshToken, email });
  return true;
}

export async function licenseSignin(body: unknown): Promise<{ status: number; body: unknown }> {
  const email = body && typeof body === "object" && typeof (body as { email?: unknown }).email === "string" ? (body as { email: string }).email : "";
  const result = await postLicense("/api/signin", { email });
  if (result.status === 200) return { status: 200, body: { ok: true } };
  return { status: result.status, body: { error: typeof result.body.error === "string" ? result.body.error : "Could not send a sign-in code." } };
}

export async function licenseActivate(dataDir: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const input = body && typeof body === "object" ? body as { email?: unknown; code?: unknown; sessionId?: unknown; refreshToken?: unknown } : {};
  const payload = {
    email: typeof input.email === "string" ? input.email : undefined,
    code: typeof input.code === "string" ? input.code : undefined,
    sessionId: typeof input.sessionId === "string" ? input.sessionId : undefined,
    refreshToken: typeof input.refreshToken === "string" ? input.refreshToken : undefined,
  };
  const result = await postLicense("/api/token", payload);
  if (result.status === 200) {
    if (!saveIssued(dataDir, result.body, typeof payload.email === "string" ? payload.email : "")) {
      return { status: 502, body: { error: "The license server signed a token this app does not trust." } };
    }
    return { status: 200, body: licenseStatus(dataDir) };
  }
  if (result.status === 401 || result.status === 402) clearLicense(dataDir);
  return { status: result.status, body: { error: typeof result.body.error === "string" ? result.body.error : "Subscription required" } };
}

export async function licenseRefresh(dataDir: string): Promise<{ status: number; body: unknown }> {
  const refreshToken = readLicenseFile(dataDir)?.refreshToken;
  if (!refreshToken) return { status: 200, body: licenseStatus(dataDir) };
  const result = await postLicense("/api/token", { refreshToken });
  if (result.status === 200) {
    if (!saveIssued(dataDir, result.body, readLicenseFile(dataDir)?.email || "")) {
      return { status: 502, body: { error: "The license server signed a token this app does not trust." } };
    }
  } else if (result.status === 401 || result.status === 402) {
    clearLicense(dataDir);
  }
  return { status: 200, body: licenseStatus(dataDir) };
}

export async function licenseCheckout(body: unknown): Promise<{ status: number; body: unknown }> {
  const email = body && typeof body === "object" && typeof (body as { email?: unknown }).email === "string" ? (body as { email: string }).email : "";
  const result = await postLicense("/api/checkout", { email });
  const url = httpsUrl(result.body.url);
  if (result.status === 200 && url) return { status: 200, body: { url } };
  return { status: result.status === 200 ? 502 : result.status, body: { error: typeof result.body.error === "string" ? result.body.error : "Could not start checkout." } };
}

export async function licensePortal(dataDir: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const email = body && typeof body === "object" && typeof (body as { email?: unknown }).email === "string"
    ? (body as { email: string }).email
    : readLicenseFile(dataDir)?.email || "";
  const result = await postLicense("/api/portal", { email });
  const url = httpsUrl(result.body.url);
  if (result.status === 200 && url) return { status: 200, body: { url } };
  return { status: result.status === 200 ? 502 : result.status, body: { error: typeof result.body.error === "string" ? result.body.error : "Could not open billing." } };
}

function clearLicense(dataDir: string): void {
  const email = readLicenseFile(dataDir)?.email || "";
  writeLicenseFile(dataDir, { email });
}

export function subscriptionRequired(): { error: string; upgradeUrl: string } {
  return { error: "Subscription required", upgradeUrl: upgradeUrl() };
}
