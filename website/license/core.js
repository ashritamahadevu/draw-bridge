const crypto = require("node:crypto");
const { signEntitlement, readEntitlement } = require("./jwt");

const PRO_FEATURES = ["interview", "strictness"];
const TOKEN_TTL = 24 * 60 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;
const CODE_TTL_MS = 10 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function paidFeatures(status) {
  return status === "active" || status === "trialing" ? PRO_FEATURES.slice() : [];
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase().slice(0, 254);
}

function emailOk(email) {
  return EMAIL_RE.test(email);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function same(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

class MemoryKv {
  constructor() { this.map = new Map(); }
  async get(key) { return this.map.has(key) ? this.map.get(key) : null; }
  async set(key, value) {
    if (value === null) this.map.delete(key);
    else this.map.set(key, value);
  }
}

async function saveRecord(kv, record) {
  if (record.customerId) await kv.set("license:customer:" + record.customerId, record);
  if (record.email) await kv.set("license:email:" + record.email, record);
}

function verifyStripeSignature(raw, header, secret, now) {
  if (!raw || !header || !secret) return false;
  const map = {};
  for (const part of String(header).split(",")) {
    const index = part.indexOf("=");
    if (index > 0) map[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  if (!map.t || !map.v1) return false;
  const age = Math.abs(now / 1000 - Number(map.t));
  if (!Number.isFinite(age) || age > 300) return false;
  const expected = crypto.createHmac("sha256", secret).update(map.t + "." + raw).digest("hex");
  return same(expected, map.v1);
}

function sessionPaid(session) {
  return !!session && (session.payment_status === "paid" || session.payment_status === "no_payment_required" || session.status === "complete");
}

async function issue(deps, email, features, now) {
  const jti = crypto.randomBytes(16).toString("hex");
  const iat = Math.floor(now / 1000);
  const token = signEntitlement(deps.privateKey, { sub: email, features, exp: iat + TOKEN_TTL, iat, typ: "entitlement" });
  const refreshToken = signEntitlement(deps.privateKey, { sub: email, jti, exp: iat + REFRESH_TTL, iat, typ: "refresh" });
  await deps.kv.set("license:refresh:" + email, { jti });
  return { token, refreshToken, features, email };
}

async function handleCheckout(deps, body) {
  const email = normalizeEmail(body?.email);
  if (body?.email && !emailOk(email)) return { status: 400, body: { error: "invalid_email" } };
  if (!deps.priceId) return { status: 503, body: { error: "not_configured" } };
  const session = await deps.stripe.createCheckout({
    email: emailOk(email) ? email : "",
    priceId: deps.priceId,
    successUrl: deps.successUrl,
    cancelUrl: deps.cancelUrl,
  });
  if (!session?.url || !String(session.url).startsWith("https://")) return { status: 502, body: { error: "stripe" } };
  return { status: 200, body: { url: session.url } };
}

async function handleWebhook(deps, raw, signature, now = Date.now()) {
  if (!verifyStripeSignature(raw, signature, deps.webhookSecret, now)) return { status: 400, body: { error: "invalid_signature" } };
  let event;
  try { event = JSON.parse(raw); } catch { return { status: 400, body: { error: "invalid_json" } }; }
  if (event.type === "checkout.session.completed") {
    const session = event.data?.object || {};
    const email = normalizeEmail(session.customer_email || session.customer_details?.email);
    let status = "active";
    let currentPeriodEnd = null;
    if (session.subscription && deps.stripe?.retrieveSubscription) {
      const sub = await deps.stripe.retrieveSubscription(session.subscription);
      status = sub?.status || status;
      currentPeriodEnd = sub?.current_period_end ?? null;
    }
    await saveRecord(deps.kv, {
      customerId: session.customer || "",
      email,
      status,
      currentPeriodEnd,
      features: paidFeatures(status),
    });
  } else if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const sub = event.data?.object || {};
    const status = event.type === "customer.subscription.deleted" ? "canceled" : sub.status;
    const existing = sub.customer ? await deps.kv.get("license:customer:" + sub.customer) : null;
    await saveRecord(deps.kv, {
      customerId: sub.customer || existing?.customerId || "",
      email: existing?.email || "",
      status,
      currentPeriodEnd: sub.current_period_end ?? null,
      features: paidFeatures(status),
    });
  }
  return { status: 200, body: { received: true } };
}

async function handleSignin(deps, body, now = Date.now()) {
  const email = normalizeEmail(body?.email);
  if (!emailOk(email)) return { status: 400, body: { error: "invalid_email" } };
  const record = await deps.kv.get("license:email:" + email);
  if (!record) return { status: 404, body: { error: "No subscription for that email." } };
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  await deps.kv.set("license:code:" + email, { hash: sha256(code), exp: now + CODE_TTL_MS });
  try { await deps.sendMail({ to: email, code }); }
  catch (err) {
    if (err instanceof Error && err.message === "email_not_configured") return { status: 503, body: { error: "not_configured" } };
    throw err;
  }
  return { status: 200, body: { ok: true } };
}

async function recordFromSession(deps, session) {
  const email = normalizeEmail(session.customer_email || session.customer_details?.email);
  let record = email ? await deps.kv.get("license:email:" + email) : null;
  if (!record && session.subscription && deps.stripe?.retrieveSubscription) {
    const sub = await deps.stripe.retrieveSubscription(session.subscription);
    record = {
      customerId: session.customer || sub?.customer || "",
      email,
      status: sub?.status || "",
      currentPeriodEnd: sub?.current_period_end ?? null,
      features: paidFeatures(sub?.status),
    };
    await saveRecord(deps.kv, record);
  }
  return record;
}

async function handleToken(deps, body, now = Date.now()) {
  if (body?.sessionId) {
    const session = await deps.stripe.retrieveSession(String(body.sessionId));
    if (!sessionPaid(session)) return { status: 402, body: { error: "Subscription required" } };
    const record = await recordFromSession(deps, session);
    if (!record?.features?.length) return { status: 402, body: { error: "Subscription required" } };
    return { status: 200, body: await issue(deps, record.email, record.features, now) };
  }
  if (body?.email && body?.code) {
    const email = normalizeEmail(body.email);
    const stored = await deps.kv.get("license:code:" + email);
    if (!stored || stored.exp < now || !same(stored.hash, sha256(String(body.code)))) return { status: 401, body: { error: "Invalid code" } };
    await deps.kv.set("license:code:" + email, null);
    const record = await deps.kv.get("license:email:" + email);
    if (!record?.features?.length) return { status: 402, body: { error: "Subscription required" } };
    return { status: 200, body: await issue(deps, email, record.features, now) };
  }
  if (body?.refreshToken) {
    const claims = readEntitlement(deps.publicKey, String(body.refreshToken));
    const iatNow = Math.floor(now / 1000);
    if (!claims || claims.typ !== "refresh" || typeof claims.sub !== "string" || typeof claims.exp !== "number" || claims.exp < iatNow) {
      return { status: 401, body: { error: "Invalid refresh token" } };
    }
    const current = await deps.kv.get("license:refresh:" + claims.sub);
    if (!current || current.jti !== claims.jti) return { status: 401, body: { error: "Invalid refresh token" } };
    const record = await deps.kv.get("license:email:" + claims.sub);
    if (!record?.features?.length) return { status: 402, body: { error: "Subscription required" } };
    return { status: 200, body: await issue(deps, claims.sub, record.features, now) };
  }
  return { status: 400, body: { error: "Missing credentials" } };
}

async function handlePortal(deps, body) {
  const email = normalizeEmail(body?.email);
  if (!emailOk(email)) return { status: 400, body: { error: "invalid_email" } };
  const record = await deps.kv.get("license:email:" + email);
  if (!record?.customerId) return { status: 404, body: { error: "No subscription for that email." } };
  const portal = await deps.stripe.createPortal({ customerId: record.customerId, returnUrl: deps.cancelUrl || deps.successUrl });
  if (!portal?.url || !String(portal.url).startsWith("https://")) return { status: 502, body: { error: "stripe" } };
  return { status: 200, body: { url: portal.url } };
}

module.exports = {
  MemoryKv,
  PRO_FEATURES,
  handleCheckout,
  handleWebhook,
  handleSignin,
  handleToken,
  handlePortal,
  verifyStripeSignature,
};
