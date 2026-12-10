// paymentProvisioningService.js
// Orchestrates automatic business provisioning after an OpenPay payment succeeds.
//
// WHY this does not call authService.registerBusiness():
//   registerBusiness() always calls bcrypt.hash(payload.password, 10) treating the
//   input as plain text. pending_onboardings stores a pre-hashed password_hash.
//   Calling registerBusiness with a bcrypt hash as "password" would double-hash it,
//   making those credentials permanently unusable. This service replicates the same
//   DB transaction logic directly, inserting the pre-hashed value as-is.
//
// WHY onboardingService.js was not modified:
//   That file handles the in-app first-run wizard (categories, POS template, settings).
//   This file handles the payment-triggered automatic account creation. Separate concerns.

const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const { resolveBusinessClassification } = require("../utils/business");
const { initializeBusinessSubscriptionForNewBusiness } = require("./businessSubscriptionService");
const { saveAuditLog } = require("./auditLogService");
const { sendPaymentFailedEmail, sendReactivationEmail } = require("./emailService");
const { seedInitialCatalogInSavepoint } = require("./initialCatalogSeedService");

// ---------------------------------------------------------------------------
// Internal helpers (same logic as authService / businessService)
// ---------------------------------------------------------------------------

function slugify(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

// Derive a username from the owner's email address.
// "owner@clinica.mx" → "owner"
function usernameFromEmail(email) {
  const local = String(email || "").split("@")[0];
  return slugify(local) || "admin";
}

// Inside the provisioning transaction, so the business and the mark commit together.
async function markProvisioned(client, orderId, businessId, userId) {
  await client.query(
    `UPDATE pending_onboardings
     SET status = 'provisioned',
         provisioned_business_id = $1,
         provisioned_user_id = $2,
         updated_at = NOW()
     WHERE order_id = $3`,
    [businessId, userId, String(orderId)]
  );
}

function onboardingPlanType(row) {
  return row?.plan_type === "yearly" ? "yearly" : "monthly";
}

// Links the business subscription to the Openpay customer/subscription of the paid
// signup, so later renewal webhooks resolve the business (resolveBusinessIdFromTransaction
// matches business_subscriptions.openpay_customer_id). Plain SET: safe to repeat.
async function copyOnboardingBillingToSubscription(client, businessId, row) {
  await client.query(
    `UPDATE business_subscriptions
     SET openpay_customer_id = $1,
         openpay_subscription_id = $2,
         openpay_plan_id = $3,
         plan_type = $4,
         subscription_amount = $5,
         payment_provider = 'openpay',
         updated_at = NOW()
     WHERE business_id = $6`,
    [
      row.openpay_customer_id || null,
      row.openpay_subscription_id || null,
      row.openpay_plan_id || null,
      onboardingPlanType(row),
      row.amount === null || row.amount === undefined ? null : Number(row.amount),
      businessId
    ]
  );
}

// ---------------------------------------------------------------------------
// createPendingOnboarding
// Persists a row to pending_onboardings BEFORE the card is charged.
// The plain-text password is bcrypt-hashed here so it is never stored at rest.
//
// payload: {
//   order_id        {string}  required — OpenPay order_id or equivalent unique ID
//   business_name   {string}  required
//   owner_name      {string}  required
//   email           {string}  required — becomes the admin login email
//   password        {string}  required — plain text; hashed before insert
//   pos_type        {string}  required — e.g. "Tienda", "Dentista"
//   plan_type       {string}  default "monthly"
//   plan_name       {string}  required — human-readable plan label
//   amount          {number}  required — charge amount
//   openpay_customer_id?    {string}
//   openpay_plan_id?        {string}
//   openpay_subscription_id? {string}
//   raw_checkout_payload?   {object}
// }
// ---------------------------------------------------------------------------

async function createPendingOnboarding(payload) {
  const {
    order_id,
    business_name,
    owner_name,
    email,
    password,
    pos_type,
    plan_type = "monthly",
    plan_name,
    amount,
    openpay_customer_id = null,
    openpay_plan_id = null,
    openpay_subscription_id = null,
    raw_checkout_payload = null
  } = payload;

  if (!order_id) throw new ApiError(400, "order_id is required");
  if (!business_name) throw new ApiError(400, "business_name is required");
  if (!owner_name) throw new ApiError(400, "owner_name is required");
  if (!email) throw new ApiError(400, "email is required");
  if (!password) throw new ApiError(400, "password is required");
  if (!pos_type) throw new ApiError(400, "pos_type is required");
  if (!plan_name) throw new ApiError(400, "plan_name is required");
  if (amount === undefined || amount === null) throw new ApiError(400, "amount is required");

  const password_hash = await bcrypt.hash(password, 10);
  const idempotency_key = crypto.randomUUID();

  const { rows } = await pool.query(
    `INSERT INTO pending_onboardings (
       order_id,
       openpay_customer_id,
       openpay_plan_id,
       openpay_subscription_id,
       business_name,
       owner_name,
       email,
       password_hash,
       pos_type,
       plan_type,
       plan_name,
       amount,
       currency,
       status,
       idempotency_key,
       raw_checkout_payload,
       created_at,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'MXN', 'pending', $13, $14, NOW(), NOW())
     RETURNING *`,
    [
      String(order_id),
      openpay_customer_id || null,
      openpay_plan_id || null,
      openpay_subscription_id || null,
      String(business_name).trim(),
      String(owner_name).trim(),
      String(email).trim().toLowerCase(),
      password_hash,
      String(pos_type),
      String(plan_type),
      String(plan_name),
      Number(amount),
      idempotency_key,
      raw_checkout_payload ? JSON.stringify(raw_checkout_payload) : null
    ]
  );

  console.info(`[PROVISIONING] Pending onboarding created: order_id=${order_id}`);
  return rows[0];
}

// ---------------------------------------------------------------------------
// provisionBusinessFromOnboarding
// Called by handleWebhook after charge.succeeded.
// Idempotent: safe to call multiple times for the same order_id.
//
// Provisions in a single transaction (pending row locked FOR UPDATE first):
//   1. businesses row
//   2. users row (role=admin, pre-stored password_hash inserted directly)
//   3. company_profiles row
//   4. default branch + initial catalog seed (seed in a savepoint)
//   5. business_subscriptions row (via initializeBusinessSubscriptionForNewBusiness)
//   6. audit log entry
//   7. pending_onboarding marked 'provisioned'
// The welcome email is sent by the caller, only when the result has created: true.
//
// options.allowFailed (internal retry only): a 'failed' row is set back to
// 'pending' under the row lock and provisioned again; the retry endpoint counts
// the attempt itself. Without it (webhook) a 'failed' row is rejected as before.
// Result flags: created (a NEW business), linked (repair: an existing business
// with this Openpay customer was linked), reactivated, alreadyProvisioned.
// ---------------------------------------------------------------------------

async function provisionBusinessFromOnboarding(orderId, { allowFailed = false } = {}) {
  const row = await getPendingOnboarding(orderId);
  const failStatuses = allowFailed ? ["pending", "failed"] : ["pending"];

  if (!row) {
    // No pending onboarding for this order — may be a recurring subscription renewal
    console.info(`[PROVISIONING] No pending onboarding for order_id=${orderId}, skipping`);
    return null;
  }

  // Idempotency guard — webhook may fire more than once for the same charge
  if (row.status === "provisioned") {
    console.info(`[PROVISIONING] order_id=${orderId} already provisioned, skipping`);
    return {
      alreadyProvisioned: true,
      created: false,
      provisioned_business_id: row.provisioned_business_id,
      provisioned_user_id: row.provisioned_user_id
    };
  }

  // A failed onboarding is only re-provisioned through the internal retry (allowFailed)
  if (row.status === "failed" && !allowFailed) {
    throw new ApiError(
      409,
      `Onboarding for order_id=${orderId} is in failed state and cannot be re-provisioned automatically`
    );
  }

  // Webhook path: count the attempt in its own committed statement (no max gate:
  // Openpay's own retries must never be blocked). Best-effort, never blocks provisioning.
  if (!allowFailed) {
    try {
      await pool.query(
        `UPDATE pending_onboardings
         SET provision_attempts = provision_attempts + 1, last_attempt_at = NOW()
         WHERE order_id = $1 AND status = 'pending'`,
        [String(orderId)]
      );
    } catch {
      console.error(`[PROVISIONING] Could not count attempt for order_id=${orderId}`);
    }
  }

  const { business_name, owner_name, email, password_hash, pos_type, plan_name } = row;

  // Derive business_type and normalized pos_type (same utility as authService)
  const classification = resolveBusinessClassification({ pos_type });
  const businessType = classification.business_type;
  const resolvedPosType = classification.pos_type;

  if (!businessType || !resolvedPosType) {
    const reason = `Invalid pos_type "${pos_type}" — cannot resolve business classification`;
    await _markFailed(orderId, reason, failStatuses);
    throw new ApiError(400, reason);
  }

  const slugBase = slugify(business_name) || "negocio";
  const baseUsername = usernameFromEmail(email);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Serialize duplicate webhooks for the same order: the second one waits here and
    // re-reads the status once the first one has committed (or rolled back).
    const { rows: lockedRows } = await client.query(
      `SELECT status, provisioned_business_id, provisioned_user_id
       FROM pending_onboardings
       WHERE order_id = $1
       FOR UPDATE`,
      [String(orderId)]
    );
    const locked = lockedRows[0];
    if (locked?.status === "provisioned") {
      await client.query("ROLLBACK");
      console.info(`[PROVISIONING] order_id=${orderId} already provisioned (after lock), skipping`);
      return {
        alreadyProvisioned: true,
        created: false,
        provisioned_business_id: locked.provisioned_business_id,
        provisioned_user_id: locked.provisioned_user_id
      };
    }
    if (locked?.status === "failed" && allowFailed) {
      // Retry: back to 'pending' inside this transaction (a ROLLBACK restores 'failed').
      await client.query(
        `UPDATE pending_onboardings
         SET status = 'pending', failure_reason = NULL, updated_at = NOW()
         WHERE order_id = $1`,
        [String(orderId)]
      );
    } else if (!locked || locked.status !== "pending") {
      throw new ApiError(
        409,
        `Onboarding for order_id=${orderId} is in ${locked?.status || "missing"} state and cannot be re-provisioned automatically`
      );
    }

    // Repair: a business already linked to this Openpay customer (e.g. created
    // before the 'provisioned' mark lived inside the transaction) is linked, never
    // duplicated. No seed, no welcome email.
    if (row.openpay_customer_id) {
      const { rows: linkedRows } = await client.query(
        `SELECT bs.business_id,
                (SELECT u.id FROM users u
                 WHERE u.business_id = bs.business_id AND u.role = 'admin'
                 ORDER BY u.id LIMIT 1) AS user_id
         FROM business_subscriptions bs
         WHERE bs.openpay_customer_id = $1
         ORDER BY bs.business_id
         LIMIT 1`,
        [String(row.openpay_customer_id)]
      );
      const linked = linkedRows[0];
      if (linked) {
        await markProvisioned(client, orderId, Number(linked.business_id), linked.user_id === null ? null : Number(linked.user_id));
        await client.query("COMMIT");
        console.info(`[PROVISIONING] order_id=${orderId} linked to existing business_id=${linked.business_id}`);
        return {
          linked: true,
          created: false,
          alreadyProvisioned: false,
          business: { id: Number(linked.business_id) },
          user: { id: linked.user_id === null ? null : Number(linked.user_id) }
        };
      }
    }

    // If the email already exists in a cancelled or trial-expired business, reactivate it instead of creating a new one
    const { rows: cancelledEmailRows } = await client.query(
      `SELECT u.id AS user_id, u.business_id, u.full_name
       FROM users u
       JOIN business_subscriptions bs ON bs.business_id = u.business_id
       WHERE LOWER(u.email) = LOWER($1)
         AND (
           bs.subscription_status = 'cancelled'
           OR (bs.trial_ends_at IS NOT NULL AND bs.trial_ends_at < NOW())
         )
       LIMIT 1`,
      [String(email).trim().toLowerCase()]
    );
    const cancelledUser = cancelledEmailRows[0];
    if (cancelledUser) {
      const nextPaymentDate = new Date();
      nextPaymentDate.setMonth(nextPaymentDate.getMonth() + (onboardingPlanType(row) === "yearly" ? 12 : 1));
      const nextPaymentDateStr = nextPaymentDate.toISOString().slice(0, 10);

      await client.query(
        `UPDATE business_subscriptions
         SET subscription_status  = 'active',
             cancelled_at         = NULL,
             cancellation_reason  = '',
             enforcement_enabled  = TRUE,
             next_payment_date    = $1,
             last_payment_date    = CURRENT_DATE,
             trial_ends_at        = NULL,
             trial_started_at     = NULL,
             updated_at           = NOW()
         WHERE business_id = $2`,
        [nextPaymentDateStr, cancelledUser.business_id]
      );
      await client.query(
        `UPDATE users SET is_active = TRUE, updated_at = NOW() WHERE business_id = $1`,
        [cancelledUser.business_id]
      );
      await copyOnboardingBillingToSubscription(client, cancelledUser.business_id, row);
      await markProvisioned(client, orderId, cancelledUser.business_id, cancelledUser.user_id);
      await client.query("COMMIT");

      console.info(
        `[PROVISIONING] Reactivated cancelled business_id=${cancelledUser.business_id}, order_id=${orderId}`
      );

      sendReactivationEmail(String(email).trim().toLowerCase(), {
        businessName: String(business_name).trim(),
        ownerName: String(owner_name).trim(),
        nextPaymentDate: nextPaymentDateStr
      }).catch(() => {});

      return {
        business: { id: cancelledUser.business_id },
        user: { id: cancelledUser.user_id },
        reactivated: true,
        created: false,
        alreadyProvisioned: false
      };
    }

    // Guard: business name must be unique (case-insensitive), same as registerBusiness
    const { rows: existingBusiness } = await client.query(
      "SELECT id FROM businesses WHERE LOWER(name) = LOWER($1) LIMIT 1",
      [business_name]
    );
    if (existingBusiness[0]) {
      // Marked failed (with this reason) by the catch below, after ROLLBACK releases the row
      // lock: writing it here through another pool connection would wait on our own lock.
      throw new ApiError(409, `Business "${business_name}" already exists`);
    }

    // Slug uniqueness loop — same algorithm as registerBusiness and createBusiness
    let slug = slugBase;
    let counter = 1;
    while (true) {
      const { rows } = await client.query(
        "SELECT id FROM businesses WHERE slug = $1 LIMIT 1",
        [slug]
      );
      if (!rows[0]) break;
      counter += 1;
      slug = `${slugBase}-${counter}`;
    }

    // 1. Create the business row
    const { rows: businessRows } = await client.query(
      `INSERT INTO businesses (name, slug, business_type, pos_type, is_active, created_by, updated_by)
       VALUES ($1, $2, $3, $4, TRUE, NULL, NULL)
       RETURNING *`,
      [String(business_name).trim(), slug, businessType, resolvedPosType]
    );
    const business = businessRows[0];

    // Ensure username is unique; add random suffix if already taken
    const { rows: existingUserRows } = await client.query(
      "SELECT id FROM users WHERE username = $1 OR email = $2 LIMIT 1",
      [baseUsername, String(email).trim().toLowerCase()]
    );
    const username = existingUserRows[0]
      ? `${baseUsername}_${crypto.randomBytes(3).toString("hex")}`
      : baseUsername;

    // 2. Create the admin user — password_hash is already hashed, insert directly (no re-hash)
    const { rows: userRows } = await client.query(
      `INSERT INTO users (
         username, email, full_name, password_hash, role, pos_type, business_id,
         is_active, must_change_password, password_changed_at
       )
       VALUES ($1, $2, $3, $4, 'admin', $5, $6, TRUE, FALSE, NOW())
       RETURNING *`,
      [
        username,
        String(email).trim().toLowerCase(),
        String(owner_name).trim(),
        password_hash,
        resolvedPosType,
        business.id
      ]
    );
    const user = userRows[0];

    // 3. Back-patch created_by on the business (same pattern as registerBusiness)
    await client.query(
      `UPDATE businesses
       SET created_by = $1, updated_by = $1, updated_at = NOW()
       WHERE id = $2`,
      [user.id, business.id]
    );

    // 4. Create the company profile
    await client.query(
      `INSERT INTO company_profiles (business_id, profile_key, general_settings, is_active, created_by, updated_by)
       VALUES ($1, 'default', '{}'::jsonb, TRUE, $2, $2)
       ON CONFLICT (business_id, profile_key) DO NOTHING`,
      [business.id, user.id]
    );

    // 4a. Default branch (same shape as the init.js backfill), only if none exists
    await client.query(
      `INSERT INTO branches (business_id, name, pos_type, is_default, is_active, created_at, updated_at)
       SELECT $1, $2, $3, TRUE, TRUE, NOW(), NOW()
       WHERE NOT EXISTS (SELECT 1 FROM branches WHERE business_id = $1 AND is_default = TRUE)`,
      [business.id, business.name, resolvedPosType]
    );

    // 4b. Initial catalog for the giro (guided giros only get their seed-run mark), in a
    // savepoint: a seed failure is logged and the business is still created.
    await seedInitialCatalogInSavepoint(client, business, "[PROVISIONING]");

    // 5. Initialize subscription (enforcement=true, monthly, anchor=today)
    await initializeBusinessSubscriptionForNewBusiness(business, user.id, false, client, { planType: onboardingPlanType(row) });

    // 5a. Persist plan_name from the onboarding record into business_subscriptions
    if (plan_name) {
      await client.query(
        `UPDATE business_subscriptions SET plan_name = $1, updated_at = NOW() WHERE business_id = $2`,
        [String(plan_name), business.id]
      );
    }

    // 5b. Openpay ids, cycle and amount of the paid signup (renewals match on these)
    await copyOnboardingBillingToSubscription(client, business.id, row);

    // 6. Audit log entry consistent with registerBusiness
    await saveAuditLog({
      business_id: business.id,
      usuario_id: user.id,
      modulo: "auth",
      accion: "register_business",
      entidad_tipo: "business",
      entidad_id: business.id,
      detalle_anterior: {},
      detalle_nuevo: {
        entity: "business_onboarding",
        source: "openpay_webhook",
        order_id: orderId,
        business,
        owner_user_id: user.id
      },
      motivo: "Automated provisioning after payment",
      metadata: { onboarding: true, role: "admin", order_id: orderId }
    }, { client });

    // 7. Same transaction: the business and its 'provisioned' mark commit together
    await markProvisioned(client, orderId, business.id, user.id);
    await client.query("COMMIT");

    console.info(
      `[PROVISIONING] Business provisioned: order_id=${orderId}, ` +
      `business_id=${business.id}, user_id=${user.id}`
    );

    return { business, user, created: true, alreadyProvisioned: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(`[PROVISIONING] Error provisioning order_id=${orderId}:`, error.message);
    // Marcar onboarding como failed para que el polling lo detecte (nunca pisa 'provisioned').
    // Retry mode also matches 'failed': the ROLLBACK restored it, and the new reason must replace the old one.
    try {
      await pool.query(
        `UPDATE pending_onboardings
         SET status = 'failed', failure_reason = $2, updated_at = NOW()
         WHERE order_id = $1 AND status = ANY($3::text[])`,
        [orderId, String(error?.message || "Unknown error").slice(0, 500), failStatuses]
      );
    } catch (updateErr) {
      console.error('[PROVISIONING] Could not mark onboarding as failed:', updateErr.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// markOnboardingFailed
// Called by handleWebhook after charge.failed / subscription.charge.failed.
// Safe to call when no pending onboarding exists (e.g., renewal charges).
// ---------------------------------------------------------------------------

async function markOnboardingFailed(orderId, reason = "") {
  const row = await getPendingOnboarding(orderId);

  if (!row) {
    console.info(`[PROVISIONING] No pending onboarding for order_id=${orderId}, nothing to mark failed`);
    return null;
  }

  // Already provisioned means a subsequent charge failure on a live subscription — not our concern here
  if (row.status === "provisioned") {
    console.info(`[PROVISIONING] order_id=${orderId} already provisioned, skipping failure mark`);
    return row;
  }

  await _markFailed(orderId, reason);

  await sendPaymentFailedEmail(row.email, {
    businessName: row.business_name,
    ownerName: row.owner_name,
    amount: row.amount,
    currency: row.currency || "MXN"
  });

  return { ...row, status: "failed", failure_reason: reason };
}

// ---------------------------------------------------------------------------
// markOnboardingRefunded
// The charge that paid this signup was fully refunded: terminal 'failed' with
// reason charge_refunded (no email, no provisioning). Stores the charge id if none.
// Never overwrites charge_after_refund (a newer paid charge needs a human).
// ---------------------------------------------------------------------------

async function markOnboardingRefunded(orderId, chargeId, statuses = ["pending"]) {
  const { rowCount } = await pool.query(
    `UPDATE pending_onboardings
     SET status = 'failed',
         failure_reason = 'charge_refunded',
         openpay_charge_id = COALESCE(openpay_charge_id, $2),
         updated_at = NOW()
     WHERE order_id = $1
       AND status = ANY($3::text[])
       AND failure_reason IS DISTINCT FROM 'charge_after_refund'`,
    [String(orderId), chargeId ? String(chargeId) : null, statuses]
  );
  if (rowCount) console.warn(`[PROVISIONING] Marked failed: order_id=${orderId}, reason=charge_refunded`);
  return rowCount > 0;
}

// ---------------------------------------------------------------------------
// markOnboardingChargeAfterRefund
// A verified charge arrived for a row already failed as charge_refunded: no
// provisioning; reason charge_after_refund so it shows again in provisioning issues
// (not retryable automatically). The new charge id replaces the refunded one, so a
// manual retry verifies the charge that is actually paid.
// ---------------------------------------------------------------------------

async function markOnboardingChargeAfterRefund(orderId, chargeId) {
  const { rowCount } = await pool.query(
    `UPDATE pending_onboardings
     SET failure_reason = 'charge_after_refund',
         openpay_charge_id = $2,
         updated_at = NOW()
     WHERE order_id = $1 AND status = 'failed' AND failure_reason = 'charge_refunded'`,
    [String(orderId), String(chargeId)]
  );
  if (rowCount) console.warn(`[PROVISIONING] Charge after refund: order_id=${orderId}, not provisioned`);
  return rowCount > 0;
}

// ---------------------------------------------------------------------------
// recordWelcomeEmailFailure
// Leaves a failed welcome email in audit_logs (order_id only, no personal data),
// so it does not live only in the server log. Never throws.
// ---------------------------------------------------------------------------

async function recordWelcomeEmailFailure(businessId, orderId, source) {
  try {
    const { saved } = await saveAuditLog({
      business_id: businessId,
      usuario_id: null,
      modulo: "onboarding",
      accion: "welcome_email_failed",
      entidad_tipo: "business",
      entidad_id: businessId,
      detalle_anterior: {},
      detalle_nuevo: { order_id: String(orderId), source },
      motivo: "Welcome email could not be sent",
      metadata: { order_id: String(orderId), source }
    }, { strict: false });
    if (!saved) throw new Error("not saved");
  } catch {
    console.error(`[PROVISIONING] Could not audit welcome email failure for order_id=${orderId}`);
  }
}

// ---------------------------------------------------------------------------
// getPendingOnboarding
// Simple lookup by order_id. Returns null if not found.
// ---------------------------------------------------------------------------

async function getPendingOnboarding(orderId) {
  const { rows } = await pool.query(
    `SELECT *
     FROM pending_onboardings
     WHERE order_id = $1
     LIMIT 1`,
    [String(orderId)]
  );
  return rows[0] || null;
}

// ---------------------------------------------------------------------------
// Internal: write failure status without sending email (used inside transactions)
// ---------------------------------------------------------------------------

async function _markFailed(orderId, reason, statuses = ["pending"]) {
  await pool.query(
    `UPDATE pending_onboardings
     SET status = 'failed', failure_reason = $1, updated_at = NOW()
     WHERE order_id = $2 AND status = ANY($3::text[])`,
    [String(reason || "Unknown error").slice(0, 500), String(orderId), statuses]
  ).catch((dbError) => {
    console.error(`[PROVISIONING] Failed to write failure status for order_id=${orderId}:`, dbError.message);
  });
  console.warn(`[PROVISIONING] Marked failed: order_id=${orderId}, reason=${reason}`);
}

module.exports = {
  createPendingOnboarding,
  provisionBusinessFromOnboarding,
  markOnboardingFailed,
  markOnboardingRefunded,
  markOnboardingChargeAfterRefund,
  recordWelcomeEmailFailure,
  getPendingOnboarding
};
