// Manual/internal retry of a paid onboarding whose provisioning failed or got
// stuck (POST /internal/provisioning/:orderId/retry, ankode-agent or an operator).
// Never creates Openpay customers, subscriptions or charges: it only re-verifies
// the charge that already paid, counts the attempt and re-runs provisioning.
// Logs and responses carry the order_id only (no email, names or Openpay ids).
const pool = require("../db/pool");
const openPayService = require("./openPayService");
const paymentProvisioningService = require("./paymentProvisioningService");
const emailService = require("./emailService");
const { maxProvisioningAttempts } = require("./provisioningIssuesService");

const CHARGE_ID_PATTERN = /^[A-Za-z0-9]{10,40}$/;
const RETRYABLE_STATUSES = ["pending", "failed"];

// Pure decision. verification:
//   { chargeId: null }                       -> no charge known
//   { chargeId, transient: true }            -> Openpay unreachable
//   { chargeId, result: { ok, reason } }     -> evaluateChargeVerification result
// Returns { ok, status, reason }.
function decideRetry(row, verification, maxAttempts) {
  if (!row) return { ok: false, status: 404, reason: "not_found" };
  if (row.status === "provisioned") return { ok: false, status: 200, reason: "already_provisioned" };
  if (!RETRYABLE_STATUSES.includes(row.status)) return { ok: false, status: 409, reason: "state_changed" };
  if (!verification || !verification.chargeId) return { ok: false, status: 409, reason: "charge_unknown" };
  if (verification.transient) return { ok: false, status: 503, reason: "verification_unavailable" };
  if (!verification.result?.ok) return { ok: false, status: 409, reason: verification.result?.reason || "charge_not_verified" };
  if (Number(row.provision_attempts || 0) >= maxAttempts) return { ok: false, status: 409, reason: "max_attempts" };
  return { ok: true, status: 200, reason: null };
}

function parseRetryBody(body = {}) {
  const raw = body?.charge_id;
  if (raw === undefined || raw === null || raw === "") return { chargeId: null, invalid: false };
  if (typeof raw !== "string" || !CHARGE_ID_PATTERN.test(raw)) return { chargeId: null, invalid: true };
  return { chargeId: raw, invalid: false };
}

async function readRow(orderId, db) {
  const { rows } = await db.query(
    `SELECT order_id, status, amount, openpay_customer_id, openpay_charge_id, provision_attempts,
            provisioned_business_id, email, owner_name, business_name, plan_name
     FROM pending_onboardings
     WHERE order_id = $1
     LIMIT 1`,
    [String(orderId)]
  );
  return rows[0] || null;
}

// Same welcome email the webhook sends after a fresh provisioning. sendWelcomeEmail
// never throws and returns whether it was sent; a failure is left in audit_logs.
async function sendWelcome(row, businessId) {
  let sent = false;
  try {
    sent = (await emailService.sendWelcomeEmail(row.email, {
      ownerName: row.owner_name,
      businessName: row.business_name,
      email: row.email,
      planName: row.plan_name,
      amount: row.amount
    })) === true;
  } catch {
    sent = false;
  }
  if (!sent) {
    console.error(`[PROVISIONING-RETRY] Welcome email failed for order_id=${row.order_id}`);
    await paymentProvisioningService.recordWelcomeEmailFailure(businessId, row.order_id, "retry");
  }
  return sent;
}

// Returns { status, body } for the route.
async function retryProvisioning(orderId, body, { env = process.env, db = pool } = {}) {
  const { chargeId: bodyChargeId, invalid } = parseRetryBody(body);
  if (invalid) return { status: 400, body: { error: "invalid_charge_id" } };
  const maxAttempts = maxProvisioningAttempts(env);
  const row = await readRow(orderId, db);

  let verification = null;
  if (row && RETRYABLE_STATUSES.includes(row.status)) {
    // The charge already verified by the webhook wins over one sent in the body.
    const chargeId = row.openpay_charge_id || bodyChargeId;
    verification = { chargeId };
    if (chargeId) {
      try {
        const charge = await openPayService.verifyCharge(chargeId, { customerId: row.openpay_customer_id });
        verification.result = openPayService.evaluateChargeVerification(charge, {
          expectedCustomerId: row.openpay_customer_id,
          expectedAmount: row.amount
        });
        if (verification.result.ok && Number(charge?.refunded_amount) > 0) {
          console.warn(`[PROVISIONING-RETRY] Partial refund on verified charge: order_id=${orderId}`);
        }
      } catch (error) {
        if (!error?.transient) throw error;
        verification.transient = true;
      }
    }
  }

  const decision = decideRetry(row, verification, maxAttempts);
  if (decision.reason === "already_provisioned") {
    return { status: 200, body: { result: "already_provisioned", welcome_email_sent: false, business_id: row.provisioned_business_id ?? null } };
  }
  if (!decision.ok) {
    if (decision.reason === "charge_refunded") {
      // Terminal: the charge that paid it was refunded (same mark as the webhook).
      try {
        await paymentProvisioningService.markOnboardingRefunded(orderId, verification.chargeId, ["pending", "failed"]);
      } catch {
        console.error(`[PROVISIONING-RETRY] Could not mark refunded: order_id=${orderId}`);
      }
    }
    console.warn(`[PROVISIONING-RETRY] Rejected: order_id=${orderId}, reason=${decision.reason}`);
    return { status: decision.status, body: { error: decision.reason } };
  }

  // Count the attempt in its own committed statement (also a cap under concurrency).
  const { rows: counted } = await db.query(
    `UPDATE pending_onboardings
     SET provision_attempts = provision_attempts + 1,
         last_attempt_at = NOW(),
         openpay_charge_id = COALESCE(openpay_charge_id, $2)
     WHERE order_id = $1 AND status IN ('pending', 'failed') AND provision_attempts < $3
     RETURNING provision_attempts`,
    [String(orderId), verification.chargeId, maxAttempts]
  );
  if (!counted[0]) {
    const current = await readRow(orderId, db);
    if (current?.status === "provisioned") {
      return { status: 200, body: { result: "already_provisioned", welcome_email_sent: false, business_id: null } };
    }
    const reason = Number(current?.provision_attempts || 0) >= maxAttempts ? "max_attempts" : "state_changed";
    console.warn(`[PROVISIONING-RETRY] Rejected: order_id=${orderId}, reason=${reason}`);
    return { status: 409, body: { error: reason } };
  }

  let result;
  try {
    result = await paymentProvisioningService.provisionBusinessFromOnboarding(orderId, { allowFailed: true });
  } catch {
    console.error(`[PROVISIONING-RETRY] Provisioning failed again: order_id=${orderId}`);
    return { status: 500, body: { error: "provisioning_failed" } };
  }

  if (result?.alreadyProvisioned) {
    return { status: 200, body: { result: "already_provisioned", welcome_email_sent: false, business_id: result.provisioned_business_id ?? null } };
  }
  const businessId = result?.business?.id ?? null;
  // Welcome email only for a NEW business (never for linked or reactivated).
  const welcomeSent = result?.created === true ? await sendWelcome(row, businessId) : false;
  console.info(`[PROVISIONING-RETRY] Done: order_id=${orderId}, result=${result?.linked ? "linked" : "provisioned"}`);
  return {
    status: 200,
    body: { result: result?.linked ? "linked" : "provisioned", welcome_email_sent: welcomeSent, business_id: businessId }
  };
}

module.exports = { decideRetry, parseRetryBody, retryProvisioning, CHARGE_ID_PATTERN };
