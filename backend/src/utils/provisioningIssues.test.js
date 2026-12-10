// GET /internal/provisioning/issues: pure classification/sanitizing plus the real
// router behind a stubbed pool. No database, no network beyond a local port.
// Run with: node --test src/utils/provisioningIssues.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

const TOKEN = "test-internal-token-for-provisioning";
process.env.ANKODE_INTERNAL_TOKEN = TOKEN;

const pool = require("../db/pool");
const {
  classifyProvisioningIssue,
  sanitizeFailureReason,
  parseIssuesQuery,
  maxProvisioningAttempts
} = require("../services/provisioningIssuesService");
const internalProvisioningRoutes = require("../routes/internalProvisioningRoutes");
const errorHandler = require("../middleware/errorHandler");

const NOW = new Date("2026-12-09T20:00:00.000Z");
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60 * 1000);

// ─── classifyProvisioningIssue ───────────────────────────────────────────────

test("provisioning_failed: failed con cargo; reintentable salvo falla determinista o intentos agotados", () => {
  const row = { status: "failed", has_charge_id: true, has_subscription: true, provision_attempts: 1, failure_reason: "connection terminated", updated_at: minutesAgo(5) };
  assert.deepEqual(classifyProvisioningIssue(row, NOW, 15, 3), { category: "provisioning_failed", retryable: true });
  for (const reason of ['Business "Abarrotes Sol" already exists', 'Invalid pos_type "basico" — cannot resolve business classification', "amount_mismatch", "customer mismatch"]) {
    assert.equal(classifyProvisioningIssue({ ...row, failure_reason: reason }, NOW, 15, 3).retryable, false, reason);
  }
  assert.equal(classifyProvisioningIssue({ ...row, provision_attempts: 3 }, NOW, 15, 3).retryable, false, "attempts exhausted");
  assert.equal(classifyProvisioningIssue({ ...row, provision_attempts: 2 }, NOW, 15, 3).retryable, true);
});

test("failed_unverified: failed sin cargo y con suscripcion; nunca reintentable", () => {
  const row = { status: "failed", has_charge_id: false, has_subscription: true, failure_reason: "Tarjeta declinada" };
  assert.deepEqual(classifyProvisioningIssue(row, NOW, 15, 3), { category: "failed_unverified", retryable: false });
});

test("stuck_pending: pending con suscripcion y sin cambios por mas de stale; reintentable solo con cargo", () => {
  const row = { status: "pending", has_charge_id: false, has_subscription: true, updated_at: minutesAgo(16) };
  assert.deepEqual(classifyProvisioningIssue(row, NOW, 15, 3), { category: "stuck_pending", retryable: false });
  assert.deepEqual(classifyProvisioningIssue({ ...row, has_charge_id: true }, NOW, 15, 3), { category: "stuck_pending", retryable: true });
});

test("limite de stale: exactamente en el borde todavia no esta atorada", () => {
  const base = { status: "pending", has_subscription: true, has_charge_id: true };
  assert.equal(classifyProvisioningIssue({ ...base, updated_at: minutesAgo(15) }, NOW, 15, 3), null);
  assert.equal(classifyProvisioningIssue({ ...base, updated_at: new Date(minutesAgo(15).getTime() - 1) }, NOW, 15, 3).category, "stuck_pending");
});

test("no son casos: pending sin suscripcion, provisioned, failed sin cargo ni suscripcion", () => {
  assert.equal(classifyProvisioningIssue({ status: "pending", has_subscription: false, has_charge_id: false, updated_at: minutesAgo(999) }, NOW, 15, 3), null);
  assert.equal(classifyProvisioningIssue({ status: "provisioned", has_subscription: true, has_charge_id: true }, NOW, 15, 3), null);
  assert.equal(classifyProvisioningIssue({ status: "failed", has_subscription: false, has_charge_id: false }, NOW, 15, 3), null);
});

test("charge_refunded no es caso; charge_after_refund si sale y nunca es reintentable", () => {
  const base = { status: "failed", has_subscription: true, provision_attempts: 0, updated_at: minutesAgo(5) };
  assert.equal(classifyProvisioningIssue({ ...base, has_charge_id: true, failure_reason: "charge_refunded" }, NOW, 15, 3), null);
  assert.equal(classifyProvisioningIssue({ ...base, has_charge_id: false, failure_reason: "charge_refunded" }, NOW, 15, 3), null);
  assert.deepEqual(classifyProvisioningIssue({ ...base, has_charge_id: true, failure_reason: "charge_after_refund" }, NOW, 15, 3), { category: "provisioning_failed", retryable: false });
  assert.deepEqual(classifyProvisioningIssue({ ...base, has_charge_id: false, failure_reason: "charge_after_refund" }, NOW, 15, 3), { category: "failed_unverified", retryable: false });
  // a pending row is still classified as before
  assert.equal(classifyProvisioningIssue({ status: "pending", has_subscription: true, has_charge_id: false, failure_reason: "charge_refunded", updated_at: minutesAgo(16) }, NOW, 15, 3).category, "stuck_pending");
});

test("acepta las columnas openpay_* crudas en lugar de los booleanos", () => {
  const row = { status: "failed", openpay_charge_id: "tr_1", openpay_subscription_id: "sub_1", failure_reason: "x" };
  assert.equal(classifyProvisioningIssue(row, NOW, 15, 3).category, "provisioning_failed");
});

// ─── sanitizeFailureReason ───────────────────────────────────────────────────

test("sanitizeFailureReason: texto entre comillas se reemplaza", () => {
  assert.equal(sanitizeFailureReason('Business "Abarrotes Sol" already exists'), 'Business "…" already exists');
  assert.equal(sanitizeFailureReason('a "x" b "y" c'), 'a "…" b "…" c');
  assert.equal(sanitizeFailureReason("Negocio “María” repetido"), 'Negocio "…" repetido');
  // Unclosed quote: everything after it is hidden.
  assert.equal(sanitizeFailureReason('Business "Abarrotes Sol already exists'), 'Business "…"');
});

test("sanitizeFailureReason: maximo 200 caracteres; null y undefined dan null", () => {
  assert.equal(sanitizeFailureReason("x".repeat(500)).length, 200);
  assert.equal(sanitizeFailureReason(null), null);
  assert.equal(sanitizeFailureReason(undefined), null);
  assert.equal(sanitizeFailureReason("  sin comillas  "), "sin comillas");
});

test("parseIssuesQuery y maxProvisioningAttempts: defaults y limites", () => {
  assert.deepEqual(parseIssuesQuery({}), { staleMinutes: 15, days: 30, limit: 50 });
  assert.deepEqual(parseIssuesQuery({ stale_minutes: "0", days: "1000", limit: "999" }), { staleMinutes: 1, days: 90, limit: 200 });
  assert.deepEqual(parseIssuesQuery({ stale_minutes: "abc", days: "-5", limit: "0" }), { staleMinutes: 15, days: 1, limit: 1 });
  assert.equal(maxProvisioningAttempts({}), 3);
  assert.equal(maxProvisioningAttempts({ PROVISIONING_MAX_ATTEMPTS: "5" }), 5);
  assert.equal(maxProvisioningAttempts({ PROVISIONING_MAX_ATTEMPTS: "0" }), 3);
});

// ─── Route ───────────────────────────────────────────────────────────────────

let server;
let baseUrl;
let lastQuery = null;

// Rows as the SQL returns them, plus PII columns that must never leak even if selected.
// The route classifies against the real clock, so these are relative to it.
const realMinutesAgo = (m) => new Date(Date.now() - m * 60 * 1000);
const DB_ROWS = [
  { order_id: "onb-a", status: "failed", plan_name: "Premium", plan_type: "monthly", amount: "699.00", provision_attempts: 1, has_charge_id: true, has_subscription: true, created_at: realMinutesAgo(120), updated_at: realMinutesAgo(60), last_attempt_at: realMinutesAgo(60), failure_reason: 'Business "Abarrotes Sol" already exists', email: "dueno@negocio.mx", owner_name: "Dueño", business_name: "Abarrotes Sol", openpay_customer_id: "cus_secret", openpay_subscription_id: "sub_secret" },
  { order_id: "onb-b", status: "pending", plan_name: "Básico", plan_type: "yearly", amount: "3490.00", provision_attempts: 0, has_charge_id: false, has_subscription: true, created_at: realMinutesAgo(90), updated_at: realMinutesAgo(90), last_attempt_at: null, failure_reason: null },
  { order_id: "onb-c", status: "failed", plan_name: "Básico", plan_type: "monthly", amount: "349.00", provision_attempts: 0, has_charge_id: false, has_subscription: true, created_at: realMinutesAgo(30), updated_at: realMinutesAgo(30), last_attempt_at: null, failure_reason: "Tarjeta declinada" },
  { order_id: "onb-d", status: "pending", plan_name: "Básico", plan_type: "monthly", amount: "349.00", provision_attempts: 0, has_charge_id: false, has_subscription: true, created_at: realMinutesAgo(5), updated_at: realMinutesAgo(5), last_attempt_at: null, failure_reason: null }
];

test.before(async () => {
  pool.query = async (sql, params) => {
    lastQuery = { sql, params };
    return { rows: DB_ROWS.map((row) => ({ ...row })) };
  };
  const app = express();
  app.use("/internal", internalProvisioningRoutes);
  app.use(errorHandler);
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function get(path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${path}`, { headers }, (res) => {
      let raw = "";
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw || "null") }));
    }).on("error", reject);
  });
}

test("ruta: sin token o con token incorrecto da 401 y no consulta la base", async () => {
  lastQuery = null;
  assert.equal((await get("/internal/provisioning/issues")).status, 401);
  assert.equal((await get("/internal/provisioning/issues", { authorization: "Bearer otro-token" })).status, 401);
  assert.equal((await get("/internal/provisioning/issues", { authorization: TOKEN })).status, 401);
  assert.equal(lastQuery, null);
});

test("ruta: token valido devuelve el contrato sin datos personales ni ids de Openpay", async () => {
  const { status, body } = await get("/internal/provisioning/issues", { authorization: `Bearer ${TOKEN}` });
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), ["counts", "generated_at", "items", "max_attempts", "stale_minutes"]);
  assert.deepEqual(body.counts, { provisioning_failed: 1, stuck_pending: 1, failed_unverified: 1 });
  assert.deepEqual(body.items.map((item) => item.order_id), ["onb-a", "onb-b", "onb-c"]);
  const allowed = ["amount", "category", "created_at", "failure_reason", "has_charge_id", "last_attempt_at", "order_id", "plan_name", "plan_type", "provision_attempts", "retryable", "status", "updated_at"];
  for (const item of body.items) assert.deepEqual(Object.keys(item).sort(), allowed);
  const raw = JSON.stringify(body);
  for (const secret of ["dueno@negocio.mx", "Dueño", "Abarrotes Sol", "cus_secret", "sub_secret"]) {
    assert.equal(raw.includes(secret), false, secret);
  }
  assert.equal(body.items[0].failure_reason, 'Business "…" already exists');
  assert.equal(body.items[0].retryable, false);
  assert.equal(body.items[0].amount, 699);
  // The SQL never selects the Openpay ids themselves, only booleans.
  assert.doesNotMatch(lastQuery.sql, /SELECT[\s\S]*\bopenpay_customer_id\b[\s\S]*FROM/);
  assert.match(lastQuery.sql, /openpay_subscription_id IS NOT NULL AS has_subscription/);
});

test("ruta: parametros limitados (limit, days, stale_minutes)", async () => {
  const { body } = await get("/internal/provisioning/issues?limit=1&days=1000&stale_minutes=99999", { authorization: `Bearer ${TOKEN}` });
  assert.equal(body.items.length, 1);
  assert.equal(body.stale_minutes, 1440);
  assert.deepEqual(lastQuery.params, [90]);
  // counts cover every issue, not only the returned page
  assert.equal(body.counts.failed_unverified + body.counts.provisioning_failed + body.counts.stuck_pending, 2);
});
