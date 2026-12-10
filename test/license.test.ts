import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createRequire } from "node:module";
import { featuresFromToken, effectiveStrictness, GRACE_MS } from "../src/license/entitlement";
import { readEntitlement, signEntitlement } from "../src/license/jwt";

const require = createRequire(__filename);
const core = require("../website/license/core.js") as {
  MemoryKv: new () => { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };
  handleCheckout: (deps: unknown, body: unknown) => Promise<{ status: number; body: { url?: string; error?: string } }>;
  handleWebhook: (deps: unknown, raw: string, signature: string, now?: number) => Promise<{ status: number; body: { error?: string } }>;
  handleSignin: (deps: unknown, body: unknown, now?: number) => Promise<{ status: number }>;
  handleToken: (deps: unknown, body: unknown, now?: number) => Promise<{ status: number; body: { token?: string; refreshToken?: string; error?: string; features?: string[] } }>;
  handlePortal: (deps: unknown, body: unknown) => Promise<{ status: number; body: { url?: string } }>;
};

function stripeHeader(secret: string, raw: string, now: number): string {
  const stamp = Math.floor(now / 1000);
  const v1 = createHmac("sha256", secret).update(stamp + "." + raw).digest("hex");
  return "t=" + stamp + ",v1=" + v1;
}

function keys() {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

test("strictness stays standard unless the account is entitled", () => {
  assert.equal(effectiveStrictness("strict", false), "standard");
  assert.equal(effectiveStrictness("lenient", false), "standard");
  assert.equal(effectiveStrictness("strict", true), "strict");
  assert.equal(effectiveStrictness("lenient", true), "lenient");
  assert.equal(effectiveStrictness("nope", true), "standard");
});

test("an expired token works inside the grace window and stops after it", () => {
  const pair = keys();
  const now = Date.now();
  const inside = signEntitlement(pair.privateKey, { sub: "a@b.co", features: ["interview", "strictness"], exp: Math.floor((now - 60_000) / 1000), typ: "entitlement" });
  const outside = signEntitlement(pair.privateKey, { sub: "a@b.co", features: ["interview"], exp: Math.floor((now - GRACE_MS - 60_000) / 1000), typ: "entitlement" });
  assert.deepEqual(featuresFromToken(inside, pair.publicKey, now), ["interview", "strictness"]);
  assert.deepEqual(featuresFromToken(outside, pair.publicKey, now), []);
  assert.equal(readEntitlement(pair.publicKey, inside + "x"), null);
});

test("checkout, webhook, sign-in, and a lapsed subscription gate the token", async () => {
  const pair = keys();
  const kv = new core.MemoryKv();
  const mailed: { to: string; code: string }[] = [];
  let status = "active";
  const deps = {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    kv,
    priceId: "price_test",
    webhookSecret: "whsec_test",
    successUrl: "https://drawbrdge.com/?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://drawbrdge.com/",
    sendMail: async (message: { to: string; code: string }) => { mailed.push(message); },
    stripe: {
      createCheckout: async () => ({ url: "https://checkout.stripe.com/c/test", id: "cs_test" }),
      retrieveSession: async () => ({ id: "cs_test", payment_status: "paid", status: "complete", customer: "cus_1", customer_email: "pro@example.com", subscription: "sub_1" }),
      retrieveSubscription: async () => ({ id: "sub_1", status, customer: "cus_1", current_period_end: 1_900_000_000 }),
      createPortal: async () => ({ url: "https://billing.stripe.com/p/test" }),
    },
  };
  const now = Date.now();
  const checkout = await core.handleCheckout(deps, { email: "pro@example.com" });
  assert.equal(checkout.status, 200);
  assert.match(checkout.body.url || "", /^https:\/\/checkout\.stripe\.com\//);

  const raw = JSON.stringify({
    type: "checkout.session.completed",
    data: { object: { customer: "cus_1", customer_email: "pro@example.com", subscription: "sub_1" } },
  });
  assert.equal((await core.handleWebhook(deps, raw, "t=1,v1=nope", now)).status, 400);
  assert.equal((await core.handleWebhook(deps, raw, stripeHeader(deps.webhookSecret, raw, now), now)).status, 200);

  assert.equal((await core.handleSignin(deps, { email: "missing@example.com" }, now)).status, 404);
  assert.equal((await core.handleSignin(deps, { email: "pro@example.com" }, now)).status, 200);
  assert.equal(mailed.length, 1);
  const issued = await core.handleToken(deps, { email: "pro@example.com", code: mailed[0].code }, now);
  assert.equal(issued.status, 200);
  assert.deepEqual(featuresFromToken(issued.body.token, pair.publicKey, now), ["interview", "strictness"]);
  assert.equal((await core.handleToken(deps, { email: "pro@example.com", code: mailed[0].code }, now)).status, 401);

  const portal = await core.handlePortal(deps, { email: "pro@example.com" });
  assert.equal(portal.status, 200);
  assert.match(portal.body.url || "", /^https:\/\/billing\.stripe\.com\//);

  status = "canceled";
  const canceled = JSON.stringify({
    type: "customer.subscription.deleted",
    data: { object: { customer: "cus_1", status: "canceled" } },
  });
  assert.equal((await core.handleWebhook(deps, canceled, stripeHeader(deps.webhookSecret, canceled, now), now)).status, 200);
  const again = await core.handleToken(deps, { refreshToken: issued.body.refreshToken }, now);
  assert.equal(again.status, 402);
  assert.equal(again.body.error, "Subscription required");
});

test("a token signed by the website verifier is accepted by the app", () => {
  const pair = keys();
  const website = require("../website/license/jwt.js") as { signEntitlement: (key: string, claims: Record<string, unknown>) => string };
  const token = website.signEntitlement(pair.privateKey, { sub: "pro@example.com", features: ["interview"], exp: Math.floor(Date.now() / 1000) + 60, typ: "entitlement" });
  assert.deepEqual(featuresFromToken(token, pair.publicKey, Date.now()), ["interview"]);
  assert.equal(randomBytes(1).length, 1);
});
