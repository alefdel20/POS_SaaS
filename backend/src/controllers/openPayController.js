const https = require("https");
const crypto = require("crypto");
const { body } = require("express-validator");
const asyncHandler = require("../utils/asyncHandler");
const validateRequest = require("../middleware/validateRequest");
const ApiError = require("../utils/ApiError");
const pool = require("../db/pool");
const { saveAuditLog } = require("../services/auditLogService");
const { registerBusinessSubscriptionPayment, resolveCheckoutPlan } = require("../services/businessSubscriptionService");
const { resolveBusinessClassification } = require("../utils/business");
const { requireAuth } = require("../middleware/authMiddleware");
const { normalizeRole } = require("../utils/roles");
const openPayService = require("../services/openPayService");
const { getMexicoCityDate } = require("../utils/timezone");
const {
  createPendingOnboarding,
  provisionBusinessFromOnboarding,
  markOnboardingFailed,
  markOnboardingRefunded,
  markOnboardingChargeAfterRefund,
  recordWelcomeEmailFailure,
  getPendingOnboarding
} = require("../services/paymentProvisioningService");
const { sendWelcomeEmail, sendAdminPurchaseNotification, sendPaymentConfirmationEmail, sendCancellationEmail, sendReactivationEmail } = require("../services/emailService");

// URL for the n8n workflow that sends the welcome email after a business is provisioned.
// Override per environment via N8N_WELCOME_EMAIL_URL.
const N8N_WELCOME_EMAIL_URL =
  process.env.N8N_WELCOME_EMAIL_URL || "https://chatbotsn8n.com/webhook/ankode-welcome-email";

const N8N_WEB_ORDER_URL = "https://chatbotsn8n.com/webhook/ankode-web-order";

// Fire-and-forget POST a n8n cuando una orden de web services es pagada.
// Never throws — un fallo en n8n nunca debe bloquear la respuesta del webhook.
function notifyN8nWebOrder(orderData) {
  return new Promise((resolve) => {
    try {
      const body = JSON.stringify(orderData);
      const url = new URL(N8N_WEB_ORDER_URL);
      const options = {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body)
        }
      };
      const req = https.request(options, (res) => {
        res.resume();
        console.info(`[N8N] Web order webhook responded: ${res.statusCode}`);
        resolve({ status: res.statusCode });
      });
      req.on("error", (err) => {
        console.error("[N8N] Web order webhook request error:", err.message);
        resolve(null);
      });
      req.setTimeout(8000, () => {
        req.destroy();
        console.error("[N8N] Web order webhook timed out after 8 s");
        resolve(null);
      });
      req.write(body);
      req.end();
    } catch (setupError) {
      console.error("[N8N] Web order webhook setup error:", setupError.message);
      resolve(null);
    }
  });
}

// Fire-and-forget POST to n8n. Resolves with the HTTP status (or null on error/timeout).
// Never throws — a failed n8n call must never block the webhook response.
function notifyN8nWelcomeEmail(data) {
  return new Promise((resolve) => {
    try {
      const body = JSON.stringify(data);
      const url = new URL(N8N_WELCOME_EMAIL_URL);
      const options = {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body)
        }
      };
      const req = https.request(options, (res) => {
        res.resume();
        console.info(`[N8N] Welcome email webhook responded: ${res.statusCode}`);
        resolve({ status: res.statusCode });
      });
      req.on("error", (err) => {
        console.error("[N8N] Welcome email webhook request error:", err.message);
        resolve(null);
      });
      req.setTimeout(8000, () => {
        req.destroy();
        console.error("[N8N] Welcome email webhook timed out after 8 s");
        resolve(null);
      });
      req.write(body);
      req.end();
    } catch (setupError) {
      console.error("[N8N] Welcome email webhook setup error:", setupError.message);
      resolve(null);
    }
  });
}

// Synthetic actor for system-triggered operations (webhook, automated charges).
// isSuperUser() only checks actor.role — id: null sets updated_by/usuario_id to NULL,
// which is the correct representation for a non-human system action.
const SYSTEM_ACTOR = { id: null, role: "superusuario" };

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const checkoutValidation = [
  // businessId is required for existing-business renewals; absent for new signups
  body("businessId").optional().isInt({ min: 1 }),
  body("planType").isIn(["monthly", "yearly"]),
  body("amount").isFloat({ min: 0.01 }),
  body("cardToken").if(body("paymentMethod").not().equals("spei")).trim().notEmpty(),
  body("email").isEmail().normalizeEmail(),
  body("name").optional({ nullable: true, checkFalsy: true }).trim().notEmpty(),
  // New-signup fields (required when creating a new business; absent for renewals)
  body("businessName").optional({ nullable: true, checkFalsy: true }).trim().notEmpty()
    .withMessage("businessName is required for new signups"),
  body("ownerName").optional({ nullable: true, checkFalsy: true }).trim().notEmpty()
    .withMessage("ownerName is required for new signups"),
  body("password").optional({ nullable: true, checkFalsy: true }).isLength({ min: 8 })
    .withMessage("password must be at least 8 characters"),
  body("posType").optional({ nullable: true }).trim().notEmpty()
    .withMessage("posType is required for new signups"),
  body("planName").optional({ nullable: true }).trim(),
  validateRequest
];

// ---------------------------------------------------------------------------
// Internal: resolve business_id from an OpenPay transaction object.
// 1. Looks up openpay_customer_id in business_subscriptions (most reliable).
// 2. Falls back to parsing "biz-{businessId}" prefix from order_id.
// ---------------------------------------------------------------------------

async function resolveBusinessIdFromTransaction(transaction) {
  if (!transaction) return null;

  const customerId = transaction.customer_id
    || (transaction.customer && transaction.customer.id)
    || null;

  if (customerId) {
    const { rows } = await pool.query(
      `SELECT business_id
       FROM business_subscriptions
       WHERE openpay_customer_id = $1
       LIMIT 1`,
      [String(customerId)]
    );
    if (rows[0]?.business_id) return Number(rows[0].business_id);
  }

  const orderId = String(transaction.order_id || "");
  const match = orderId.match(/^biz-(\d+)/);
  if (match) return Number(match[1]);

  return null;
}

// ---------------------------------------------------------------------------
// Internal: insert a row into subscription_payment_history.
// Always called with a transaction client so the history insert is atomic
// with any surrounding audit log writes.
// ---------------------------------------------------------------------------

async function insertPaymentHistory(client, {
  businessId,
  transactionId,
  orderId,
  provider,
  amount,
  currency,
  status,
  paymentMethod,
  cardLast4,
  cardBrand,
  errorMessage,
  rawPayload,
  paidAt
}) {
  const { rows } = await client.query(
    `INSERT INTO subscription_payment_history (
       business_id,
       openpay_transaction_id,
       openpay_order_id,
       payment_provider,
       amount,
       currency,
       status,
       payment_method,
       card_last4,
       card_brand,
       error_message,
       raw_webhook_payload,
       paid_at,
       created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
     RETURNING id`,
    [
      Number(businessId),
      transactionId || null,
      orderId || null,
      provider || "openpay",
      Number(amount) || 0,
      currency || "MXN",
      status,
      paymentMethod || null,
      cardLast4 || null,
      cardBrand || null,
      errorMessage || null,
      rawPayload ? JSON.stringify(rawPayload) : null,
      paidAt || null
    ]
  );
  return rows[0];
}

// ---------------------------------------------------------------------------
// Webhook handler
//
// OpenPay requires HTTP 200 for every event or it retries indefinitely.
// The outer try/catch ensures we NEVER propagate an error to asyncHandler
// (which would trigger errorHandler.js and return a 4xx/5xx response).
// All failures are logged and swallowed — the 200 response is always sent.
// ---------------------------------------------------------------------------

// Optional HTTP Basic auth on POST /openpay/webhook: enforced only when both
// env vars are set (configure the same pair in the Openpay webhook settings).
const WEBHOOK_BASIC_USER = process.env.OPENPAY_WEBHOOK_USER || "";
const WEBHOOK_BASIC_PASSWORD = process.env.OPENPAY_WEBHOOK_PASSWORD || "";
const WEBHOOK_BASIC_AUTH_ENABLED = Boolean(WEBHOOK_BASIC_USER && WEBHOOK_BASIC_PASSWORD);
if (!WEBHOOK_BASIC_AUTH_ENABLED) {
  console.warn("[OPENPAY-WEBHOOK] OPENPAY_WEBHOOK_USER/OPENPAY_WEBHOOK_PASSWORD not set: webhook Basic auth is disabled");
}

// Hashing first gives equal-length buffers, so timingSafeEqual never throws on length.
function safeEqual(a, b) {
  const hash = (value) => crypto.createHash("sha256").update(String(value)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

function hasValidWebhookBasicAuth(header) {
  const match = /^Basic\s+(.+)$/i.exec(String(header || ""));
  if (!match) return false;
  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 0) return false;
  const userOk = safeEqual(decoded.slice(0, separator), WEBHOOK_BASIC_USER);
  const passwordOk = safeEqual(decoded.slice(separator + 1), WEBHOOK_BASIC_PASSWORD);
  return userOk && passwordOk;
}

const handleWebhook = asyncHandler(async (req, res) => {
  if (WEBHOOK_BASIC_AUTH_ENABLED && !hasValidWebhookBasicAuth(req.headers.authorization)) {
    console.warn("[OPENPAY-WEBHOOK] Rejected: missing or invalid Basic credentials");
    return res.status(401).json({ received: false });
  }

  try {
    const rawSignature = req.headers["x-openpay-signature"];
    const isSignatureValid = openPayService.verifyWebhookSignature(
      req.rawBody instanceof Buffer ? req.rawBody : req.body,
      rawSignature
    );

    if (!isSignatureValid) {
      console.warn("[OPENPAY-WEBHOOK] Invalid or missing signature — acknowledging without processing");
      return res.status(200).json({ received: true, warning: "invalid_signature" });
    }

    const event = req.body || {};
    const eventType = String(event.type || "");
    const transaction = event.transaction || {};

    console.info(`[OPENPAY-WEBHOOK] Event received: ${eventType}`);

    if (eventType === "verification") {
      const code = event.verification_code ||
                   req.body.verification_code ||
                   null;
      if (code) {
        console.log('[OPENPAY-WEBHOOK] Verification code:', code);
        return res.status(200).send(String(code));
      }
      return res.status(200).json({ status: "ok" });
    }

    if (!["charge.succeeded", "charge.failed", "subscription.charge.failed", "spei.received", "subscription.cancelled"].includes(eventType)) {
      return res.status(200).json({ received: true });
    }

    // SPEI payment received — send confirmation email and return immediately
    if (eventType === "spei.received") {
      const custEmail = (transaction.customer && transaction.customer.email) || null;
      const custName = (transaction.customer && transaction.customer.name) || custEmail || "";
      if (custEmail) {
        sendPaymentConfirmationEmail(custEmail, {
          name: custName,
          amount: Number(transaction.amount || 0),
          currency: transaction.currency || "MXN",
          method: "SPEI"
        }).catch(() => {});
      }
      console.info(`[OPENPAY-WEBHOOK] SPEI received, txn=${transaction.id || "-"}, confirmation email queued=${Boolean(custEmail)}`);
      return res.status(200).json({ received: true });
    }

    // OpenPay-initiated cancellation (e.g. manual cancel from OpenPay dashboard).
    // Subscription object lives at event.subscription, not event.transaction.
    if (eventType === "subscription.cancelled") {
      const sub = event.subscription || {};
      const subscriptionId = sub.id || null;
      const customerId = sub.customer_id || null;
      console.info(`[OPENPAY-WEBHOOK] subscription.cancelled: subscription_id=${subscriptionId}, customer_id=${customerId}`);
      if (subscriptionId) {
        try {
          const { rows: subRows } = await pool.query(
            `SELECT business_id, subscription_status
             FROM business_subscriptions
             WHERE openpay_subscription_id = $1
             LIMIT 1`,
            [String(subscriptionId)]
          );
          const subRow = subRows[0];
          if (subRow && subRow.subscription_status !== "cancelled") {
            await pool.query(
              `UPDATE business_subscriptions
               SET subscription_status = 'cancelled',
                   cancelled_at        = NOW(),
                   cancellation_reason = 'Cancelación procesada por OpenPay',
                   enforcement_enabled = FALSE,
                   updated_at          = NOW()
               WHERE business_id = $1`,
              [subRow.business_id]
            );
            await saveAuditLog({
              business_id: subRow.business_id,
              usuario_id: null,
              modulo: "business_subscriptions",
              accion: "subscription_cancelled_by_openpay",
              entidad_tipo: "business_subscription",
              entidad_id: String(subRow.business_id),
              detalle_anterior: { subscription_status: subRow.subscription_status },
              detalle_nuevo: { subscription_status: "cancelled", source: "openpay_webhook" },
              motivo: "Webhook subscription.cancelled recibido de OpenPay",
              metadata: { openpay_subscription_id: subscriptionId, openpay_customer_id: customerId }
            });
            console.info(`[OPENPAY-WEBHOOK] subscription.cancelled applied to business_id=${subRow.business_id}`);

            // Fire-and-forget cancellation email
            pool.query(
              `SELECT u.email, u.full_name, b.name AS business_name, bs.next_payment_date
               FROM users u
               JOIN businesses b ON b.id = u.business_id
               LEFT JOIN business_subscriptions bs ON bs.business_id = u.business_id
               WHERE u.business_id = $1 AND u.role IN ('admin', 'superadmin', 'superusuario')
               ORDER BY u.id LIMIT 1`,
              [subRow.business_id]
            ).then(({ rows: ownerRows }) => {
              const owner = ownerRows[0];
              if (owner?.email) {
                sendCancellationEmail(owner.email, {
                  businessName: owner.business_name || "",
                  ownerName: owner.full_name || "",
                  accessUntil: owner.next_payment_date || null
                }).catch(() => {});
              }
            }).catch((emailErr) => {
              console.error("[OPENPAY-WEBHOOK] Failed to fetch owner for cancellation email:", emailErr.message);
            });
          } else if (!subRow) {
            console.warn(`[OPENPAY-WEBHOOK] subscription.cancelled: no business found for subscription_id=${subscriptionId}`);
          }
        } catch (cancelError) {
          console.error("[OPENPAY-WEBHOOK] subscription.cancelled handler error:", cancelError);
        }
      }
      return res.status(200).json({ received: true });
    }

    const businessId = await resolveBusinessIdFromTransaction(transaction);

    // Extract orderId and rawCustomerId early — needed to look up pending onboardings
    // before deciding whether to bail out (new signups have no businessId yet).
    const orderId = transaction.order_id || null;
    const rawCustomerId = transaction.customer_id
      || (transaction.customer && transaction.customer.id)
      || null;

    // Resolve pending onboarding for new-signup charges where no business_id exists yet.
    // Primary lookup: order_id (set by createCheckoutSession for new signups).
    // Fallback: openpay_customer_id (subscription webhooks may omit order_id).
    let pendingOnboarding = null;
    if (orderId) {
      pendingOnboarding = await getPendingOnboarding(orderId);
    }
    if (!pendingOnboarding && rawCustomerId) {
      const { rows: pobRows } = await pool.query(
        `SELECT * FROM pending_onboardings WHERE openpay_customer_id = $1 LIMIT 1`,
        [String(rawCustomerId)]
      );
      pendingOnboarding = pobRows[0] || null;
    }

    // --- Web Services Orders: interceptar antes del guard de negocio no resuelto ---
    // Un cargo de web services no tiene customer en business_subscriptions ni pending_onboardings.
    // Si el charge_id coincide en web_service_orders, lo procesamos aquí y retornamos 200.
    // Si no coincide, el flujo existente continúa sin cambios.
    if (eventType === "charge.succeeded" && transaction.id) {
      try {
        const { rows: wsRows } = await pool.query(
          `SELECT * FROM web_service_orders WHERE openpay_charge_id = $1 LIMIT 1`,
          [String(transaction.id)]
        );
        if (wsRows[0]) {
          const wsOrder = wsRows[0];
          if (wsOrder.status === "pending_payment") {
            await pool.query(
              `UPDATE web_service_orders
               SET status = 'paid', paid_at = NOW(), updated_at = NOW()
               WHERE id = $1`,
              [wsOrder.id]
            );
            console.info(`[OPENPAY-WEBHOOK] Web service order ${wsOrder.id} marked as paid (charge ${transaction.id})`);
            notifyN8nWebOrder({ ...wsOrder, paid_at: new Date().toISOString() }).catch(() => {});
          } else {
            console.info(`[OPENPAY-WEBHOOK] Web service order ${wsOrder.id} already processed (${wsOrder.status})`);
          }
          return res.status(200).json({ received: true });
        }
      } catch (wsError) {
        // Si la tabla no existe aún (migración pendiente), continúa sin romper el flujo del POS
        console.error("[OPENPAY-WEBHOOK] Web service order check error:", wsError.message);
      }
    }
    // --- Fin Web Services Orders ---

    if (!businessId && !pendingOnboarding) {
      console.warn(`[OPENPAY-WEBHOOK] Could not resolve business_id or pending onboarding for event ${eventType}`, {
        customer_id: rawCustomerId,
        order_id: orderId
      });
      return res.status(200).json({ received: true, warning: "unresolved_business" });
    }

    // Never trust the payload: confirm the charge with Openpay before touching
    // a pending signup (provisioning) or a business (renewal).
    if (eventType === "charge.succeeded") {
      // Every matched target must agree with the real charge. Signup: customer + the amount stored
      // before charging. Renewal: business_subscriptions.subscription_amount does not track what the
      // Openpay plan really charges, so only status + customer are checked.
      const expectations = [];
      if (pendingOnboarding) {
        expectations.push({ expectedCustomerId: pendingOnboarding.openpay_customer_id || null, expectedAmount: pendingOnboarding.amount });
      }
      if (businessId) {
        const { rows: subscriptionRows } = await pool.query(
          `SELECT openpay_customer_id FROM business_subscriptions WHERE business_id = $1 LIMIT 1`,
          [businessId]
        );
        expectations.push({ expectedCustomerId: subscriptionRows[0]?.openpay_customer_id || null, expectedAmount: null });
      }

      let verifiedCharge = null;
      if (transaction.id) {
        try {
          verifiedCharge = await openPayService.verifyCharge(String(transaction.id), {
            customerId: expectations[0].expectedCustomerId
          });
        } catch (verifyError) {
          // Transient (timeout, network, 5xx, our credentials): do not process; non-2xx so Openpay
          // retries later. That Openpay actually retries on non-2xx must be validated in the sandbox.
          console.error(`[OPENPAY-WEBHOOK] Charge verification unavailable for txn ${transaction.id}: ${verifyError.message}`);
          return res.status(503).json({ received: false, retry: true });
        }
      }

      const failed = expectations
        .map((expected) => ({ expected, result: openPayService.evaluateChargeVerification(verifiedCharge, expected) }))
        .find(({ result }) => !result.ok);
      if (failed) {
        console.warn(
          `[OPENPAY-WEBHOOK] charge.succeeded rejected: reason=${failed.result.reason}, txn=${transaction.id || "-"}, ` +
          `business_id=${businessId || "-"}, order_id=${pendingOnboarding?.order_id || "-"}, ` +
          `openpay_status=${verifiedCharge?.status || "-"}, openpay_amount=${verifiedCharge?.amount ?? "-"}, ` +
          `expected_amount=${failed.expected.expectedAmount ?? "-"}`
        );
        // charge_refunded is only reported after customer and amount matched the signup
        // (expectations[0]): close the row so it is not left as stuck_pending. Same response.
        if (failed.result.reason === "charge_refunded" && pendingOnboarding && failed.expected === expectations[0]) {
          try {
            await markOnboardingRefunded(pendingOnboarding.order_id, transaction.id, ["pending"]);
          } catch {
            console.error(`[OPENPAY-WEBHOOK] Could not mark refunded: order_id=${pendingOnboarding.order_id}`);
          }
        }
        return res.status(200).json({ received: true, warning: "charge_not_verified" });
      }

      // A partial refund does not block (the charge is still paid); only noted.
      if (Number(verifiedCharge?.refunded_amount) > 0) {
        console.warn(
          `[OPENPAY-WEBHOOK] Partial refund on verified charge: order_id=${pendingOnboarding?.order_id || "-"}, business_id=${businessId || "-"}`
        );
      }

      // Verified charge of a pending signup: remember which charge paid it, before
      // provisioning, so a failed provisioning can be told apart from an unpaid one.
      // Best-effort: a failure here never changes the webhook flow.
      if (pendingOnboarding && pendingOnboarding.status === "pending" && transaction.id) {
        try {
          await pool.query(
            `UPDATE pending_onboardings
             SET openpay_charge_id = $1
             WHERE order_id = $2 AND openpay_charge_id IS NULL`,
            [String(transaction.id), pendingOnboarding.order_id]
          );
        } catch {
          console.error(`[OPENPAY-WEBHOOK] Could not store charge id for order_id=${pendingOnboarding.order_id}`);
        }
      }

      // Verified charge for a signup already closed as refunded: never provisions
      // (step 3 only takes 'pending'); flag it for a human. Best-effort.
      if (pendingOnboarding && pendingOnboarding.status === "failed"
        && pendingOnboarding.failure_reason === "charge_refunded" && transaction.id) {
        try {
          await markOnboardingChargeAfterRefund(pendingOnboarding.order_id, transaction.id);
        } catch {
          console.error(`[OPENPAY-WEBHOOK] Could not flag charge after refund: order_id=${pendingOnboarding.order_id}`);
        }
      }
    }

    const transactionId = transaction.id || null;
    const amount = Number(transaction.amount || 0);
    const currency = transaction.currency || "MXN";
    const card = transaction.card || {};
    const cardLast4 = card.card_number ? String(card.card_number).slice(-4) : null;
    const cardBrand = card.brand || null;
    const creationDate = transaction.creation_date || null;

    if (eventType === "charge.succeeded") {
      // Step 1 + 2: payment history and subscription advance (existing-business path only)
      if (businessId && transactionId) {
        // Replay of an already recorded charge (Openpay retry or resent payload): never advance twice.
        const { rows: seenRows } = await pool.query(
          `SELECT 1
           FROM subscription_payment_history
           WHERE business_id = $1 AND openpay_transaction_id = $2
           LIMIT 1`,
          [businessId, String(transactionId)]
        );
        if (seenRows[0]) {
          console.info(`[OPENPAY-WEBHOOK] charge.succeeded already recorded for business ${businessId}, txn ${transactionId}: skipping`);
          return res.status(200).json({ received: true });
        }
      }
      if (businessId) {
        // Step 1: persist payment history in its own committed transaction
        const historyClient = await pool.connect();
        try {
          await historyClient.query("BEGIN");
          await insertPaymentHistory(historyClient, {
            businessId,
            transactionId,
            orderId,
            provider: "openpay",
            amount,
            currency,
            status: "succeeded",
            paymentMethod: transaction.method || "card",
            cardLast4,
            cardBrand,
            errorMessage: null,
            rawPayload: event,
            paidAt: creationDate ? new Date(creationDate).toISOString() : null
          });
          await historyClient.query("COMMIT");
        } catch (historyError) {
          await historyClient.query("ROLLBACK").catch(() => {});
          console.error("[OPENPAY-WEBHOOK] Failed to insert payment history:", historyError);
          return res.status(200).json({ received: true, warning: "history_insert_failed" });
        } finally {
          historyClient.release();
        }

        // Step 2: advance subscription dates — manages its own transaction
        // Check pre-payment status so we can send a reactivation email if the business was cancelled
        let wasCancel = false;
        try {
          const { rows: preSubRows } = await pool.query(
            `SELECT subscription_status FROM business_subscriptions WHERE business_id = $1 LIMIT 1`,
            [businessId]
          );
          wasCancel = preSubRows[0]?.subscription_status === "cancelled";
        } catch (preSubErr) {
          console.error("[OPENPAY-WEBHOOK] Failed to read pre-payment subscription status:", preSubErr.message);
        }

        try {
          const paidAtDate = creationDate
            ? getMexicoCityDate(new Date(creationDate))
            : null;

          await registerBusinessSubscriptionPayment(
            businessId,
            {
              paid_at: paidAtDate,
              note: `Cobro automático OpenPay | txn: ${transactionId || "—"}`
            },
            SYSTEM_ACTOR
          );

          console.info(
            `[OPENPAY-WEBHOOK] Subscription advanced for business ${businessId}, txn ${transactionId}`
          );

          // Send reactivation email if the business had been cancelled before this payment
          if (wasCancel) {
            pool.query(
              `SELECT u.email, u.full_name, b.name AS business_name, bs.next_payment_date
               FROM users u
               JOIN businesses b ON b.id = u.business_id
               LEFT JOIN business_subscriptions bs ON bs.business_id = u.business_id
               WHERE u.business_id = $1 AND u.role IN ('admin', 'superadmin', 'superusuario')
               ORDER BY u.id LIMIT 1`,
              [businessId]
            ).then(({ rows: ownerRows }) => {
              const owner = ownerRows[0];
              if (owner?.email) {
                sendReactivationEmail(owner.email, {
                  businessName: owner.business_name || "",
                  ownerName: owner.full_name || "",
                  nextPaymentDate: owner.next_payment_date || null
                }).catch(() => {});
              }
            }).catch((reaErr) => {
              console.error("[OPENPAY-WEBHOOK] Failed to fetch owner for reactivation email:", reaErr.message);
            });
          }
        } catch (subError) {
          // History is already committed — payment is recorded. Log for manual follow-up.
          console.error(
            `[OPENPAY-WEBHOOK] Payment history saved but subscription dates not advanced for business ${businessId}:`,
            subError
          );
        }
      }

      // Send payment confirmation to existing business customer
      if (businessId) {
        const custEmail = (transaction.customer && transaction.customer.email) || null;
        const custName = (transaction.customer && transaction.customer.name) || custEmail || "";
        if (custEmail) {
          sendPaymentConfirmationEmail(custEmail, {
            name: custName,
            amount,
            currency,
            method: "tarjeta"
          }).catch(() => {});
        }
      }

      // Step 3: provision a new business if this charge belongs to a new signup
      if (pendingOnboarding && pendingOnboarding.status === "pending") {
        try {
          const provisionResult = await provisionBusinessFromOnboarding(pendingOnboarding.order_id);
          // linked (repair of an existing business) never sends the welcome email again.
          // Reactivation: the customer already got the reactivation email from provisioning;
          // only the internal "Nueva compra" notice is sent (replaces F9's extra welcome).
          if (provisionResult?.reactivated) {
            console.info(
              `[OPENPAY-WEBHOOK] Business reactivated for order_id=${pendingOnboarding.order_id}`
            );
            await sendAdminPurchaseNotification(pendingOnboarding.email, {
              email: pendingOnboarding.email,
              planName: pendingOnboarding.plan_name,
              amount: pendingOnboarding.amount
            });
          } else if (provisionResult?.created) {
            console.info(
              `[OPENPAY-WEBHOOK] Business provisioned for order_id=${pendingOnboarding.order_id}`
            );
            // notifyN8nWelcomeEmail kept for reference — replaced by direct sendWelcomeEmail
            const welcomeSent = await sendWelcomeEmail(pendingOnboarding.email, {
              ownerName: pendingOnboarding.owner_name,
              businessName: pendingOnboarding.business_name,
              email: pendingOnboarding.email,
              planName: pendingOnboarding.plan_name,
              amount: pendingOnboarding.amount
            }).catch(() => false);
            if (welcomeSent !== true) {
              console.error(`[OPENPAY-WEBHOOK] Welcome email failed for order_id=${pendingOnboarding.order_id}`);
              await recordWelcomeEmailFailure(provisionResult.business?.id, pendingOnboarding.order_id, "webhook");
            }
          }
        } catch (provisionError) {
          console.error(
            `[OPENPAY-WEBHOOK] Business provisioning failed for order_id=${pendingOnboarding.order_id}:`,
            provisionError
          );
        }
      }
    } else {
      // charge.failed or subscription.charge.failed
      const errorDesc = transaction.error_message
        || event.error_message
        || `Cargo fallido (${eventType})`;

      // Log payment failure for existing businesses (subscription_payment_history requires business_id)
      if (businessId) {
        const failClient = await pool.connect();
        try {
          await failClient.query("BEGIN");

          await insertPaymentHistory(failClient, {
            businessId,
            transactionId,
            orderId,
            provider: "openpay",
            amount,
            currency,
            status: "failed",
            paymentMethod: transaction.method || "card",
            cardLast4,
            cardBrand,
            errorMessage: errorDesc,
            rawPayload: event,
            paidAt: null
          });

          await saveAuditLog({
            business_id: businessId,
            usuario_id: null,
            modulo: "business_subscriptions",
            accion: "subscription_charge_failed",
            entidad_tipo: "subscription_payment_history",
            entidad_id: transactionId,
            detalle_anterior: {},
            detalle_nuevo: { event_type: eventType, amount, currency, error: errorDesc },
            motivo: errorDesc,
            metadata: { openpay_transaction_id: transactionId, event_type: eventType }
          }, { client: failClient });

          await failClient.query("COMMIT");
          console.warn(
            `[OPENPAY-WEBHOOK] Charge failed for business ${businessId}, txn ${transactionId}: ${errorDesc}`
          );
        } catch (failError) {
          await failClient.query("ROLLBACK").catch(() => {});
          console.error("[OPENPAY-WEBHOOK] Failed to log charge failure:", failError);
        } finally {
          failClient.release();
        }
      }

      // Mark pending onboarding as failed (new-signup path)
      if (pendingOnboarding) {
        try {
          await markOnboardingFailed(pendingOnboarding.order_id, errorDesc);
        } catch (onboardingFailError) {
          console.error(
            `[OPENPAY-WEBHOOK] markOnboardingFailed error for order_id=${pendingOnboarding.order_id}:`,
            onboardingFailError
          );
        }
      }
    }
  } catch (unexpectedError) {
    // Last-resort catch — should not normally be reached
    console.error("[OPENPAY-WEBHOOK] Unexpected error:", unexpectedError);
  }

  return res.status(200).json({ received: true });
});

// ---------------------------------------------------------------------------
// Webhook verification: OpenPay sends GET or POST with verification_code
// ---------------------------------------------------------------------------
const verifyWebhook = asyncHandler(async (req, res) => {
  console.log('[OPENPAY-VERIFY] method:', req.method);

  const verificationCode =
    req.query.verification_code ||
    (req.body && req.body.verification_code) ||
    null;

  if (verificationCode) {
    console.log('[OPENPAY-VERIFY] Responding with code:', verificationCode);
    return res.status(200).send(String(verificationCode));
  }

  console.log('[OPENPAY-VERIFY] No verification_code found');
  return res.status(200).json({ status: "ok" });
});

// ---------------------------------------------------------------------------
// Checkout decision (pure: no DB, no Openpay). Runs before any side effect.
// Returns { kind: "signup" | "renewal", plan, businessId } or throws ApiError.
// Order: SPEI and hardware are rejected, then the plan is resolved from the
// server catalog (400 unknown/paused, 503 plan id not configured), then the
// path-specific checks (giro and signup fields; renewal auth runs in the handler).
// ---------------------------------------------------------------------------

function decideCheckout(body = {}, env = process.env) {
  if (body.paymentMethod === "spei") {
    throw new ApiError(400, "El pago por SPEI no está disponible por el momento. Usa tarjeta de crédito o débito.");
  }
  if (body.planName === "Carrito" || body.posType === "cart" || body.isCartCheckout === true) {
    throw new ApiError(400, "Los paquetes de hardware no están disponibles por el momento.");
  }

  const plan = resolveCheckoutPlan(body.planName, body.planType, env);
  const businessId = parseInt(body.businessId, 10) || null;

  // Renewal of an existing business (businessId without password): auth is checked by the caller.
  if (businessId && !body.password) {
    return { kind: "renewal", plan, businessId };
  }

  // Same classification provisioning uses: a giro it cannot resolve would fail after the charge.
  const classification = body.posType ? resolveBusinessClassification({ pos_type: body.posType }) : null;
  if (!classification?.business_type || !classification?.pos_type) {
    throw new ApiError(400, "Selecciona el giro de tu negocio");
  }
  if (!body.password || !body.businessName || !body.ownerName) {
    throw new ApiError(400, "Faltan datos para crear tu cuenta: nombre del negocio, tu nombre y contraseña.");
  }
  return { kind: "signup", plan, businessId: null };
}

// requireAuth (the same token verification as every authenticated route) run inline,
// because /openpay/checkout is a public route.
function authenticateInline(req, res) {
  return new Promise((resolve, reject) => {
    requireAuth(req, res, (error) => (error ? reject(error) : resolve()));
  });
}

// ---------------------------------------------------------------------------
// Checkout session: customer → plan → subscription
// Called by an authenticated admin user to initiate a recurring subscription.
// ---------------------------------------------------------------------------

const createCheckoutSession = asyncHandler(async (req, res) => {
  const {
    planType,
    cardToken,
    email,
    name,
    paymentMethod,
    deviceSessionId,
    // New-signup fields
    businessName,
    ownerName,
    password,
    posType,
    planName
  } = req.body;

  // SPEI (no account is provisioned from it yet) and hardware (paused) are rejected here,
  // and plan/giro are validated, before any DB row, Openpay customer or charge exists.
  const decision = decideCheckout(req.body);
  const { plan } = decision;
  const normalized = planType;
  const amount = plan.amount;
  const isNewSignup = decision.kind === "signup";

  // The client amount is accepted for compatibility but never charged or stored.
  const clientAmount = Number(req.body.amount);
  if (!Number.isFinite(clientAmount) || Math.abs(clientAmount - amount) >= 0.005) {
    console.warn(`[CHECKOUT] Client amount ${req.body.amount} differs from catalog amount ${amount} (plan=${plan.key}, cycle=${planType})`);
  }

  let businessId = null;
  if (decision.kind === "renewal") {
    await authenticateInline(req, res);
    if (Number(req.user.business_id) !== decision.businessId) {
      throw new ApiError(403, "No puedes modificar la suscripción de otro negocio");
    }
    if (!["admin", "superusuario"].includes(normalizeRole(req.user.role))) {
      throw new ApiError(403, "Solo el administrador del negocio puede contratar el plan");
    }
    businessId = Number(req.user.business_id);
  }

  console.log("[CHECKOUT] Request received:", {
    paymentMethod,
    isNewSignup,
    businessId,
    plan: plan.key,
    planType,
    posType
  });

  // ---------------------------------------------------------------------------
  // Path A — New business signup (no existing businessId)
  // Order: createPendingOnboarding → OpenPay customer → plan → subscription
  // ---------------------------------------------------------------------------
  if (isNewSignup) {
    console.log("[CHECKOUT] Taking Path A — new business signup");

    // Validar correo duplicado antes de cobrar
    const { rows: existingUserRows } = await pool.query(
      `SELECT u.id, u.business_id, u.is_active,
              bs.subscription_status, bs.trial_ends_at, bs.cancelled_at
       FROM users u
       JOIN business_subscriptions bs ON bs.business_id = u.business_id
       WHERE LOWER(u.email) = LOWER($1)
       LIMIT 1`,
      [email]
    );

    if (existingUserRows.length > 0) {
      const existing = existingUserRows[0];
      const isTrialExpired = existing.trial_ends_at && new Date(existing.trial_ends_at) < new Date();
      const isCancelled = existing.subscription_status === "cancelled";

      if (!isTrialExpired && !isCancelled) {
        throw new ApiError(409, "Ya existe una cuenta activa con ese correo electrónico. Inicia sesión en pos.ankode.cloud");
      }
      // trial vencido o cancelado → el webhook manejará la reactivación, continuar
    }

    // Generate a unique order_id that the webhook will use to find this pending row
    const orderId = `onb-${crypto.randomBytes(8).toString("hex")}`;

    // 1. Persist the pending onboarding BEFORE charging the card.
    //    Password is bcrypt-hashed inside createPendingOnboarding — never stored plain.
    let pendingRow;
    try {
      pendingRow = await createPendingOnboarding({
        order_id: orderId,
        business_name: businessName,
        owner_name: ownerName,
        email: String(email).trim(),
        password,
        pos_type: posType,
        plan_type: normalized,
        plan_name: plan.plan_name,
        amount: Number(amount),
        openpay_plan_id: plan.openpayPlanId,
        raw_checkout_payload: {
          planType: normalized,
          amount: Number(amount),
          posType,
          planName: plan.plan_name,
          planKey: plan.key
        }
      });
    } catch (onboardingError) {
      console.error("[CHECKOUT] createPendingOnboarding failed:", onboardingError.message);
      throw new ApiError(400, "No se pudo registrar tu solicitud. Intenta de nuevo.");
    }

    // 2. Create OpenPay customer (no existing businessId — pass null)
    const customerId = await openPayService.createCustomer(null, name || ownerName, email);

    // 3. Store customer_id on the pending row so the webhook can find it via customer_id
    //    (subscription webhooks may not include order_id)
    await pool.query(
      `UPDATE pending_onboardings
       SET openpay_customer_id = $1, updated_at = NOW()
       WHERE order_id = $2`,
      [customerId, orderId]
    );

    // 4. Openpay plan of the chosen plan and cycle, from the server catalog
    const planId = plan.openpayPlanId;

    // 5. Create OpenPay subscription — card token linked to the recurring plan
    const subscriptionId = await openPayService.createSubscription(customerId, planId, cardToken);

    // 6. Update pending row with all OpenPay IDs for reference
    await pool.query(
      `UPDATE pending_onboardings
       SET openpay_plan_id = $1,
           openpay_subscription_id = $2,
           updated_at = NOW()
       WHERE order_id = $3`,
      [planId, subscriptionId, orderId]
    );

    return res.status(201).json({
      success: true,
      subscriptionId,
      customerId,
      planId,
      orderId
    });
  }

  // ---------------------------------------------------------------------------
  // Path B — Existing business renewal (businessId present, no password).
  // Authenticated above; businessId is the user's own business. Plan and amount
  // come from the catalog (the stored openpay_plan_id is never reused).
  // ---------------------------------------------------------------------------
  console.log("[CHECKOUT] Taking Path B — existing business renewal");

  // 1. Ensure OpenPay customer exists for this business (idempotent)
  const customerId = await openPayService.createCustomer(businessId, name, email);

  // 2. Openpay plan of the chosen plan and cycle, from the server catalog
  const planId = plan.openpayPlanId;

  // 3. Create OpenPay subscription — links the card token to the recurring plan
  const subscriptionId = await openPayService.createSubscription(customerId, planId, cardToken);

  // 4. Persist all OpenPay IDs back to business_subscriptions
  await pool.query(
    `UPDATE business_subscriptions
     SET openpay_customer_id     = $1,
         openpay_plan_id         = $2,
         openpay_subscription_id = $3,
         payment_provider        = 'openpay',
         subscription_amount     = $4,
         subscription_currency   = 'MXN',
         plan_type               = $5,
         plan_name               = COALESCE($6, plan_name),
         updated_at              = NOW()
     WHERE business_id = $7`,
    [customerId, planId, subscriptionId, Number(amount), normalized, plan.plan_name, Number(businessId)]
  );

  await saveAuditLog({
    business_id: Number(businessId),
    usuario_id: req.user?.id || null,
    modulo: "business_subscriptions",
    accion: "openpay_checkout_created",
    entidad_tipo: "business_subscription",
    entidad_id: String(businessId),
    detalle_anterior: {},
    detalle_nuevo: {
      openpay_customer_id: customerId,
      openpay_plan_id: planId,
      openpay_subscription_id: subscriptionId,
      plan_type: normalized,
      amount: Number(amount)
    },
    motivo: "OpenPay subscription initiated",
    metadata: { plan_type: normalized, payment_provider: "openpay" }
  });

  res.status(201).json({
    success: true,
    subscriptionId,
    customerId,
    planId
  });
});

// ---------------------------------------------------------------------------
// Anti-fraud middleware — runs before createCheckoutSession
// ---------------------------------------------------------------------------

const _ipAttempts = new Map();
const _DISPOSABLE_DOMAINS = new Set([
  "mailinator.com", "guerrillamail.com", "tempmail.com", "throwam.com", "yopmail.com"
]);

const antifraudCheck = (req, res, next) => {
  const ip = req.ip || req.connection?.remoteAddress || "unknown";
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;

  const record = _ipAttempts.get(ip);
  if (record && now < record.resetAt) {
    if (record.count >= 5) {
      return res.status(429).json({ error: "Demasiados intentos, intenta más tarde" });
    }
    record.count += 1;
  } else {
    _ipAttempts.set(ip, { count: 1, resetAt: now + windowMs });
  }

  const email = String(req.body?.email || "");
  const domain = email.split("@")[1]?.toLowerCase();
  if (domain && _DISPOSABLE_DOMAINS.has(domain)) {
    return res.status(400).json({ error: "Email no válido" });
  }

  const amount = parseFloat(req.body?.amount) || 0;
  if (amount > 15000) {
    return res.status(400).json({ error: "Monto fuera de rango permitido" });
  }

  next();
};

module.exports = {
  checkoutValidation,
  handleWebhook,
  verifyWebhook,
  createCheckoutSession,
  antifraudCheck,
  decideCheckout
};
