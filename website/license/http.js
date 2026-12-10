const { createPrivateKey, createPublicKey } = require("node:crypto");
const { handleCheckout, handlePortal, handleSignin, handleToken, handleWebhook } = require("./core");
const { stripeClient } = require("./stripe");

function pem(value) {
  return String(value || "").replace(/\\n/g, "\n").trim();
}

function redisKv() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  async function command(args) {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    if (!response.ok) throw new Error("redis " + response.status);
    const json = await response.json();
    return json.result;
  }
  return {
    async get(key) {
      const result = await command(["GET", key]);
      if (!result) return null;
      try { return JSON.parse(result); } catch { return null; }
    },
    async set(key, value) {
      if (value === null) { await command(["DEL", key]); return; }
      const ttl = key.startsWith("license:code:") ? ["EX", "600"] : [];
      await command(["SET", key, JSON.stringify(value), ...ttl]);
    },
  };
}

async function sendMail({ to, code }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("email_not_configured");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.LICENSE_FROM_EMAIL || "DrawBridge <noreply@drawbrdge.com>",
      to,
      subject: "Your DrawBridge sign-in code",
      text: "Your DrawBridge sign-in code is " + code + ". It expires in 10 minutes.",
    }),
  });
  if (!response.ok) throw new Error("email");
}

function deps() {
  const privatePem = pem(process.env.LICENSE_SIGNING_KEY);
  const kv = redisKv();
  const secret = process.env.STRIPE_SECRET_KEY;
  if (!privatePem || !kv || !secret) return null;
  const privateKey = createPrivateKey(privatePem);
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  return {
    privateKey,
    publicKey,
    kv,
    stripe: stripeClient(secret),
    priceId: process.env.STRIPE_PRICE_ID || "",
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
    successUrl: process.env.LICENSE_SUCCESS_URL || "https://drawbrdge.com/?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: process.env.LICENSE_CANCEL_URL || "https://drawbrdge.com/",
    sendMail,
  };
}

function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  try { return JSON.parse(req.body || "{}"); } catch { return {}; }
}

function readRaw(req) {
  if (typeof req.body === "string") return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function createLicenseHandler(kind) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST" && !(kind === "portal" && req.method === "GET")) {
      res.setHeader("Allow", kind === "portal" ? "GET, POST" : "POST");
      return res.status(405).json({ error: "method_not_allowed" });
    }
    const config = deps();
    if (!config) return res.status(503).json({ error: "not_configured" });
    try {
      let result;
      if (kind === "webhook") result = await handleWebhook(config, await readRaw(req), req.headers["stripe-signature"] || "");
      else if (kind === "portal" && req.method === "GET") {
        const email = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("email");
        result = await handlePortal(config, { email });
      } else {
        const body = readJson(req);
        const run = { checkout: handleCheckout, signin: handleSignin, token: handleToken, portal: handlePortal }[kind];
        result = await run(config, body);
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: "server_error" });
    }
  };
}

module.exports = { createLicenseHandler };
