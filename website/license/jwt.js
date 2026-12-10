const { createPrivateKey, createPublicKey, sign, verify } = require("node:crypto");

function b64url(value) {
  return value.toString("base64url");
}

function key(value, priv) {
  if (typeof value !== "string") return value;
  return priv ? createPrivateKey(value) : createPublicKey(value);
}

function signEntitlement(privateKey, claims) {
  const header = b64url(Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })));
  const payload = b64url(Buffer.from(JSON.stringify(claims)));
  const data = Buffer.from(header + "." + payload);
  const signature = sign(null, data, key(privateKey, true));
  return header + "." + payload + "." + b64url(signature);
}

function readEntitlement(publicKey, token) {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null;
  try {
    const ok = verify(null, Buffer.from(parts[0] + "." + parts[1]), key(publicKey, false), Buffer.from(parts[2], "base64url"));
    if (!ok) return null;
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

module.exports = { signEntitlement, readEntitlement };
