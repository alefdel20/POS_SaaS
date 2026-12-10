// Read-only view of onboardings that may have been paid but not provisioned,
// for ankode-agent (GET /internal/provisioning/issues). Never returns or logs
// email, names, business name or Openpay customer/subscription ids.
const pool = require("../db/pool");

const DEFAULT_MAX_ATTEMPTS = 3;

// Failures a retry cannot fix: they need a human (data or configuration).
const DETERMINISTIC_FAILURES = [
  /already exists/i,
  /invalid pos_type/i,
  /amount[_ ]mismatch/i,
  /customer[_ ]mismatch/i,
  /charge_after_refund/i
];

function maxProvisioningAttempts(env = process.env) {
  const value = Number.parseInt(env.PROVISIONING_MAX_ATTEMPTS, 10);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_ATTEMPTS;
}

function clampInt(raw, { fallback, min, max }) {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

// Query params validated and clamped (invalid values fall back to the default).
function parseIssuesQuery(query = {}) {
  return {
    staleMinutes: clampInt(query.stale_minutes, { fallback: 15, min: 1, max: 1440 }),
    days: clampInt(query.days, { fallback: 30, min: 1, max: 90 }),
    limit: clampInt(query.limit, { fallback: 50, min: 1, max: 200 })
  };
}

// Quoted text often carries the business name (e.g. Business "X" already exists):
// every quoted span becomes "…", an unclosed quote hides the rest, then cap at 200.
function sanitizeFailureReason(text) {
  if (text === null || text === undefined) return null;
  const replaced = String(text)
    .replace(/"[^"]*"/g, '"…"')
    .replace(/“[^”]*”/g, '"…"');
  // Any quote left outside a "…" token is unclosed: hide everything after it.
  const parts = replaced.split('"…"');
  let value = "";
  for (let i = 0; i < parts.length; i += 1) {
    const stray = parts[i].search(/["“”]/);
    if (stray >= 0) {
      value += `${parts[i].slice(0, stray)}"…"`;
      break;
    }
    value += parts[i] + (i < parts.length - 1 ? '"…"' : "");
  }
  value = value.trim();
  return value.length > 200 ? value.slice(0, 200) : value;
}

// row: status, failure_reason, provision_attempts, updated_at, and either
// has_charge_id / has_subscription booleans or the raw openpay_* columns.
// Returns { category, retryable } or null when the row is not an issue.
function classifyProvisioningIssue(row, now, staleMinutes, maxAttempts) {
  const hasCharge = row.has_charge_id ?? Boolean(row.openpay_charge_id);
  const hasSubscription = row.has_subscription ?? Boolean(row.openpay_subscription_id);
  const attempts = Number(row.provision_attempts || 0);

  // Refunded charge: terminal, nothing to fix (charge_after_refund still shows).
  if (row.status === "failed" && row.failure_reason === "charge_refunded") return null;
  if (row.status === "failed" && hasCharge) {
    const deterministic = DETERMINISTIC_FAILURES.some((pattern) => pattern.test(String(row.failure_reason || "")));
    return { category: "provisioning_failed", retryable: !deterministic && attempts < maxAttempts };
  }
  if (row.status === "failed" && hasSubscription) {
    return { category: "failed_unverified", retryable: false };
  }
  if (row.status === "pending" && hasSubscription) {
    const updatedAt = new Date(row.updated_at).getTime();
    const staleBefore = new Date(now).getTime() - staleMinutes * 60 * 1000;
    if (Number.isFinite(updatedAt) && updatedAt < staleBefore) {
      return { category: "stuck_pending", retryable: hasCharge };
    }
  }
  return null;
}

const toIso = (value) => (value ? new Date(value).toISOString() : null);

async function listProvisioningIssues(query = {}, { env = process.env, now = new Date(), db = pool } = {}) {
  const { staleMinutes, days, limit } = parseIssuesQuery(query);
  const maxAttempts = maxProvisioningAttempts(env);

  // created_at/updated_at are TIMESTAMP (no zone) written in the America/Mexico_City
  // session time zone: AT TIME ZONE turns them into real instants for node-pg.
  // Only booleans leave the DB for the Openpay ids.
  const { rows } = await db.query(
    `SELECT order_id,
            status,
            plan_name,
            plan_type,
            amount,
            provision_attempts,
            openpay_charge_id IS NOT NULL AS has_charge_id,
            openpay_subscription_id IS NOT NULL AS has_subscription,
            created_at AT TIME ZONE 'America/Mexico_City' AS created_at,
            updated_at AT TIME ZONE 'America/Mexico_City' AS updated_at,
            last_attempt_at,
            failure_reason
     FROM pending_onboardings
     WHERE status IN ('failed', 'pending')
       AND (openpay_charge_id IS NOT NULL OR openpay_subscription_id IS NOT NULL)
       AND created_at AT TIME ZONE 'America/Mexico_City' > NOW() - make_interval(days => $1::int)
     ORDER BY updated_at DESC, order_id ASC`,
    [days]
  );

  const counts = { provisioning_failed: 0, stuck_pending: 0, failed_unverified: 0 };
  const items = [];
  for (const row of rows) {
    const issue = classifyProvisioningIssue(row, now, staleMinutes, maxAttempts);
    if (!issue) continue;
    counts[issue.category] += 1;
    if (items.length >= limit) continue;
    items.push({
      order_id: row.order_id,
      category: issue.category,
      status: row.status,
      retryable: issue.retryable,
      plan_name: row.plan_name || null,
      plan_type: row.plan_type || null,
      amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
      provision_attempts: Number(row.provision_attempts || 0),
      has_charge_id: Boolean(row.has_charge_id),
      created_at: toIso(row.created_at),
      updated_at: toIso(row.updated_at),
      last_attempt_at: toIso(row.last_attempt_at),
      failure_reason: sanitizeFailureReason(row.failure_reason)
    });
  }

  return {
    generated_at: new Date(now).toISOString(),
    stale_minutes: staleMinutes,
    max_attempts: maxAttempts,
    counts,
    items
  };
}

module.exports = {
  classifyProvisioningIssue,
  sanitizeFailureReason,
  parseIssuesQuery,
  maxProvisioningAttempts,
  listProvisioningIssues
};
