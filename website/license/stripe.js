function formBody(fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  return params.toString();
}

async function stripeCall(secret, method, path, fields) {
  const response = await fetch("https://api.stripe.com/v1" + path, {
    method,
    headers: { Authorization: "Bearer " + secret, "Content-Type": "application/x-www-form-urlencoded" },
    body: method === "GET" ? undefined : formBody(fields || {}),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(json.error?.message || "stripe");
  return json;
}

function stripeClient(secret) {
  return {
    createCheckout: ({ email, priceId, successUrl, cancelUrl }) => stripeCall(secret, "POST", "/checkout/sessions", {
      mode: "subscription",
      "line_items[0][price]": priceId,
      "line_items[0][quantity]": "1",
      customer_email: email || undefined,
      success_url: successUrl,
      cancel_url: cancelUrl,
    }).then((session) => ({ url: session.url, id: session.id })),
    retrieveSession: (id) => stripeCall(secret, "GET", "/checkout/sessions/" + encodeURIComponent(id)).then((session) => ({
      id: session.id,
      payment_status: session.payment_status,
      status: session.status,
      customer: session.customer,
      customer_email: session.customer_details?.email || session.customer_email || "",
      subscription: session.subscription,
    })),
    retrieveSubscription: (id) => stripeCall(secret, "GET", "/subscriptions/" + encodeURIComponent(id)).then((sub) => ({
      id: sub.id,
      status: sub.status,
      customer: sub.customer,
      current_period_end: sub.current_period_end,
    })),
    createPortal: ({ customerId, returnUrl }) => stripeCall(secret, "POST", "/billing_portal/sessions", {
      customer: customerId,
      return_url: returnUrl,
    }).then((session) => ({ url: session.url })),
  };
}

module.exports = { stripeClient };
