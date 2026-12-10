import { LICENSE_PUBLIC_KEY } from "./publicKey";
import { readEntitlement } from "./jwt";

export const LICENSE_API = process.env.DRAWBRIDGE_LICENSE_API || "https://drawbrdge.com";
export const GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const PRO = new Set(["interview", "strictness"]);

export function verificationKey(): string {
  return process.env.DRAWBRIDGE_LICENSE_PUBLIC_KEY || LICENSE_PUBLIC_KEY;
}

export function upgradeUrl(): string {
  return LICENSE_API.replace(/\/$/, "");
}

/** Features from a signed token. A valid signature still counts until exp plus the offline grace. */
export function featuresFromToken(token: string | null | undefined, publicKey: string, now: number): string[] {
  if (!token) return [];
  const claims = readEntitlement(publicKey, token);
  if (!claims || claims.typ !== "entitlement" || !Array.isArray(claims.features)) return [];
  if (typeof claims.exp !== "number" || now > claims.exp * 1000 + GRACE_MS) return [];
  return claims.features.filter((feature): feature is string => typeof feature === "string" && PRO.has(feature));
}

let cachedToken: string | null = null;

export function rememberToken(token: string | null): void {
  cachedToken = token;
}

export function hasFeature(name: string, now = Date.now()): boolean {
  return featuresFromToken(cachedToken, verificationKey(), now).includes(name);
}

/** Free accounts stay on standard. Lenient and strict are paid. */
export function effectiveStrictness(requested: string | undefined, entitled: boolean): "lenient" | "standard" | "strict" {
  const text = requested?.trim().toLowerCase();
  const value = text === "lenient" || text === "strict" ? text : "standard";
  return !entitled && value !== "standard" ? "standard" : value;
}
