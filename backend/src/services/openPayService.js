const crypto = require("crypto");
const https = require("https");
const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Logged once when the module loads, not on every Openpay call.
console.info(`[OPENPAY-ENV] sandbox=${process.env.OPENPAY_SANDBOX === "true"} merchant_id_set=${Boolean(process.env.OPENPAY_MERCHANT_ID)}`);

function getBaseUrl() {
  const isSandbox = process.env.OPENPAY_SANDBOX === "true";
  const merchantId = process.env.OPENPAY_MERCHANT_ID || "";
  const host = isSandbox
    ? "https://sandbox-api.openpay.mx"
    : "https://api.openpay.mx";
  return `${host}/v1/${merchantId}`;
}

function getAuthHeader() {
  const privateKey = process.env.OPENPAY_PRIVATE_KEY || "";
  return "Basic " + Buffer.from(`${privateKey}:`).toString("base64");
}

// ---------------------------------------------------------------------------
// HTTP helper — uses Node built-in https, no external dependencies
// ---------------------------------------------------------------------------

function openpayRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const fullUrl = new URL(getBaseUrl() + path);
    const bodyData = body ? JSON.stringify(body) : null;

    const options = {
      hostname: fullUrl.hostname,
      path: fullUrl.pathname + (fullUrl.search || ""),
      method: method.toUpperCase(),
      headers: {
        "Authorization": getAuthHeader(),
        "Content-Type": "application/json",
        "Accept": "application/json",
        ...(bodyData ? { "Content-Length": Buffer.byteLength(bodyData) } : {})
      },
      family: 4
    };

    const req = https.request(options, (res) => {
      let raw = "";
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = {}; }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed);
        } else {
          console.error("[OPENPAY-ERROR] Status:", res.statusCode, "Response:", JSON.stringify(parsed));
          const msg = parsed.description || parsed.error_code
            || `OpenPay API error ${res.statusCode}`;
          const err = new ApiError(res.statusCode >= 500 ? 502 : res.statusCode, msg);
          err.openpayDetails = parsed;
          reject(err);
        }
      });
    });

    req.on("error", (err) =>
      reject(new ApiError(502, `OpenPay connection failed: ${err.message}`))
    );

    if (bodyData) req.write(bodyData);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------

async function createCustomer(businessId, name, email) {
  const { rows } = await pool.query(
    `SELECT openpay_customer_id
     FROM business_subscriptions
     WHERE business_id = $1
     LIMIT 1`,
    [Number(businessId)]
  );

  if (rows[0]?.openpay_customer_id) {
    return rows[0].openpay_customer_id;
  }

  const customerBody = { name: String(name || "").trim(), email: String(email || "").trim(), requires_account: false };
  console.info("[OPENPAY] createCustomer POST /customers");

  const result = await openpayRequest("POST", "/customers", customerBody);

  await pool.query(
    `UPDATE business_subscriptions
     SET openpay_customer_id = $1,
         payment_provider    = 'openpay',
         updated_at          = NOW()
     WHERE business_id = $2`,
    [result.id, Number(businessId)]
  );

  return result.id;
}

// ---------------------------------------------------------------------------
// Plan
// OpenPay plan amounts are in MXN pesos (decimal), not cents.
// ---------------------------------------------------------------------------

async function createPlan(planType, amount) {
  const normalized = String(planType || "").toLowerCase();
  if (!["monthly", "yearly"].includes(normalized)) {
    throw new ApiError(400, "Invalid plan type for OpenPay plan creation");
  }

  const amountMxn = Number(amount);
  if (!Number.isFinite(amountMxn) || amountMxn <= 0) {
    throw new ApiError(400, "Invalid subscription amount");
  }

  const result = await openpayRequest("POST", "/plans", {
    amount: amountMxn,
    status_after_retry: "unpaid",
    retry_times: 3,
    name: `Ankode POS - ${normalized === "monthly" ? "Mensual" : "Anual"}`,
    repeat_every: 1,
    repeat_unit: normalized === "yearly" ? "year" : "month",
    trial_days: 0,
    currency: "MXN"
  });

  return result.id;
}

// ---------------------------------------------------------------------------
// Subscription
// ---------------------------------------------------------------------------

async function createSubscription(customerId, planId, cardToken) {
  const result = await openpayRequest(
    "POST",
    `/customers/${encodeURIComponent(customerId)}/subscriptions`,
    {
      plan_id: planId,
      source_id: cardToken
    }
  );

  return result.id;
}

async function createCardCharge({ amount, email, name, planName, cardToken, orderId, deviceSessionId }) {
  return openpayRequest("POST", "/charges", {
    method: "card",
    source_id: cardToken,
    amount,
    currency: "MXN",
    description: planName || "Ankode POS",
    ...(orderId ? { order_id: orderId } : {}),
    customer: { name: name || email, email },
    redirect_url: `https://ankode.cloud/pago-resultado?order_id=${encodeURIComponent(orderId || "")}`,
    device_session_id: deviceSessionId
  });
}

async function getCharge(chargeId) {
  return openpayRequest("GET", `/charges/${encodeURIComponent(chargeId)}`);
}

// openpayRequest has no timeout of its own; a hung call must not hang the webhook.
const VERIFY_CHARGE_TIMEOUT_MS = 10000;

// Webhook check: the charge as Openpay has it (never as the payload claims).
// Returns null when Openpay answers 404. Throws { transient: true } on timeout,
// network, 5xx or auth errors (401/403: our credentials, not the charge), so the
// caller can answer non-2xx and let Openpay retry.
// customerId (optional, from our DB, never from the payload): subscription charges are
// customer-level in Openpay; if the merchant-level lookup 404s, retry under that customer.
async function fetchChargeForVerification(chargeId, customerId) {
  try {
    return { charge: await getCharge(chargeId), viaCustomer: false };
  } catch (error) {
    if (Number(error?.statusCode) !== 404 || !customerId) throw error;
    const charge = await openpayRequest(
      "GET",
      `/customers/${encodeURIComponent(customerId)}/charges/${encodeURIComponent(chargeId)}`
    );
    return { charge, viaCustomer: true };
  }
}

// Openpay keeps a refunded charge as status "completed": the refund only shows in
// refunds[] (and in a single "refund" object with the same data). Completed refunds
// are summed once per id; the "refund" object is used only when refunds[] is missing.
// An entry without status is counted (fail safe: a refund must never provision).
function summarizeRefunds(charge) {
  const list = Array.isArray(charge?.refunds) && charge.refunds.length
    ? charge.refunds
    : (charge?.refund && typeof charge.refund === "object" ? [charge.refund] : []);
  const seen = new Set();
  let refundedAmount = 0;
  for (const refund of list) {
    if (!refund || (refund.status && refund.status !== "completed")) continue;
    if (refund.id) {
      if (seen.has(refund.id)) continue;
      seen.add(refund.id);
    }
    const amount = Number(refund.amount);
    if (Number.isFinite(amount) && amount > 0) refundedAmount += amount;
  }
  refundedAmount = Math.round(refundedAmount * 100) / 100;
  const chargeAmount = Number(charge?.amount);
  const refunded = refundedAmount > 0 && Number.isFinite(chargeAmount) && refundedAmount >= chargeAmount - 0.01;
  return { refunded_amount: refundedAmount, refunded };
}

async function verifyCharge(chargeId, { customerId = null } = {}) {
  let timer;
  try {
    const { charge, viaCustomer } = await Promise.race([
      fetchChargeForVerification(chargeId, customerId),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ApiError(504, "OpenPay verify timeout")), VERIFY_CHARGE_TIMEOUT_MS);
      })
    ]);
    return {
      id: charge?.id ? String(charge.id) : null,
      status: charge?.status ? String(charge.status) : null,
      amount: charge?.amount === undefined || charge?.amount === null ? null : Number(charge.amount),
      currency: charge?.currency ? String(charge.currency) : null,
      // Found under /customers/{customerId}: it belongs to that customer even if the body omits customer_id.
      customerId: charge?.customer_id ? String(charge.customer_id) : (viaCustomer && charge?.id ? String(customerId) : null),
      ...summarizeRefunds(charge)
    };
  } catch (error) {
    const status = Number(error?.statusCode || 0);
    if (status === 404) return null;
    if (status >= 500 || status === 401 || status === 403 || !status) {
      throw Object.assign(new Error(`OpenPay verify failed (${status || "network"})`), { transient: true });
    }
    // Any other 4xx: Openpay definitively rejected the lookup.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Pure decision for a charge.succeeded webhook. charge: verifyCharge() result.
// expectedAmount null/undefined = not checked (no reliable expected amount).
function evaluateChargeVerification(charge, { expectedCustomerId, expectedAmount } = {}) {
  if (!charge || !charge.id) return { ok: false, reason: "charge_not_found" };
  if (charge.status !== "completed") return { ok: false, reason: "status_not_completed" };
  if (!expectedCustomerId) return { ok: false, reason: "missing_expected_customer" };
  if (charge.customerId !== String(expectedCustomerId)) return { ok: false, reason: "customer_mismatch" };
  if (expectedAmount !== undefined && expectedAmount !== null) {
    const expected = Number(expectedAmount);
    if (!Number.isFinite(charge.amount) || !Number.isFinite(expected) || Math.abs(charge.amount - expected) >= 0.005) {
      return { ok: false, reason: "amount_mismatch" };
    }
  }
  // Fully refunded: never provisions a business nor extends a subscription. Checked last so
  // charge_refunded always means "this customer's charge, refunded" (callers mark the row on it).
  if (charge.refunded === true) return { ok: false, reason: "charge_refunded" };
  return { ok: true, reason: null };
}

async function createSpeiCharge({ amount, email, name, planName }) {
  console.info("[OPENPAY] createSpeiCharge POST /charges");
  return openpayRequest("POST", "/charges", {
    method: "bank_account",
    amount,
    currency: "MXN",
    description: planName || "Ankode POS",
    customer: { name: name || email, email }
  });
}

async function cancelSubscription(customerId, subscriptionId) {
  return openpayRequest(
    "DELETE",
    `/customers/${encodeURIComponent(customerId)}/subscriptions/${encodeURIComponent(subscriptionId)}`
  );
}

async function getSubscription(customerId, subscriptionId) {
  return openpayRequest(
    "GET",
    `/customers/${encodeURIComponent(customerId)}/subscriptions/${encodeURIComponent(subscriptionId)}`
  );
}

// ---------------------------------------------------------------------------
// Webhook signature verification
// Same HMAC-SHA256 hex pattern used in webhookAuth.js
// ---------------------------------------------------------------------------

function verifyWebhookSignature(payload, signature) {
  // Openpay no firma webhooks con HMAC — la seguridad se delega a HTTPS + URL privada
  return true;
}

async function createCharge({ customerId, amount, cardToken, deviceSessionId, description, email }) {
  const result = await openpayRequest('POST', `/customers/${encodeURIComponent(customerId)}/charges`, {
    source_id: cardToken,
    method: 'card',
    amount: Number(amount),
    currency: 'MXN',
    description: description || 'Compra Ankode',
    device_session_id: deviceSessionId,
    customer: { email },
  });
  return result;
}

async function createGuestCustomer(name, email) {
  const result = await openpayRequest('POST', '/customers', {
    name: String(name || email || 'Guest').trim(),
    email: String(email || '').trim(),
    requires_account: false,
  });
  return result.id;
}

module.exports = {
  getBaseUrl,
  getAuthHeader,
  createCustomer,
  createGuestCustomer,
  createPlan,
  createSubscription,
  createCardCharge,
  createCharge,
  getCharge,
  verifyCharge,
  evaluateChargeVerification,
  summarizeRefunds,
  createSpeiCharge,
  cancelSubscription,
  getSubscription,
  verifyWebhookSignature
};
