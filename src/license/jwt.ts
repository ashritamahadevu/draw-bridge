import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

export type LicenseClaims = {
  sub?: string;
  exp?: number;
  iat?: number;
  typ?: string;
  jti?: string;
  features?: unknown;
};

function b64url(value: Buffer): string {
  return value.toString("base64url");
}

function key(value: string | KeyObject, priv: boolean): KeyObject {
  if (typeof value !== "string") return value;
  return priv ? createPrivateKey(value) : createPublicKey(value);
}

/** EdDSA (Ed25519) JWT. The payload is not encrypted; the signature is what the apps trust. */
export function signEntitlement(privateKey: string | KeyObject, claims: Record<string, unknown>): string {
  const header = b64url(Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })));
  const payload = b64url(Buffer.from(JSON.stringify(claims)));
  const data = Buffer.from(header + "." + payload);
  const signature = sign(null, data, key(privateKey, true));
  return header + "." + payload + "." + b64url(signature);
}

export function readEntitlement(publicKey: string | KeyObject, token: string): LicenseClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null;
  try {
    const ok = verify(
      null,
      Buffer.from(parts[0] + "." + parts[1]),
      key(publicKey, false),
      Buffer.from(parts[2], "base64url"),
    );
    if (!ok) return null;
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as LicenseClaims;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
