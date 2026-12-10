// Provisioning retry (POST /internal/provisioning/:orderId/retry), refund detection
// in verifyCharge/evaluateChargeVerification, and the refunded check on both webhook
// paths. Stubs only: no database, no Openpay, no email. Fake data only.
// Run with: node --test src/utils/provisioningRetry.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

const TOKEN = "test-internal-token-for-retry";
process.env.ANKODE_INTERNAL_TOKEN = TOKEN;
delete process.env.PROVISIONING_MAX_ATTEMPTS;

const pool = require("../db/pool");
const openPayService = require("../services/openPayService");
const paymentProvisioningService = require("../services/paymentProvisioningService");
const emailService = require("../services/emailService");
const subscriptionService = require("../services/businessSubscriptionService");
const { decideRetry } = require("../services/provisioningRetryService");
const internalProvisioningRoutes = require("../routes/internalProvisioningRoutes");
const { handleWebhook } = require("../controllers/openPayController");
const nodemailer = require("nodemailer");
const realSendWelcomeEmail = emailService.sendWelcomeEmail;
const { recordWelcomeEmailFailure } = paymentProvisioningService;

// ─── decideRetry ─────────────────────────────────────────────────────────────

const ROW = { order_id: "onb-1", status: "failed", provision_attempts: 0 };
const VERIFIED = { chargeId: "trabc1234567", result: { ok: true, reason: null } };

test("decideRetry: tabla de decisiones", () => {
  const cases = [
    [null, VERIFIED, { ok: false, status: 404, reason: "not_found" }],
    [{ ...ROW, status: "provisioned" }, VERIFIED, { ok: false, status: 200, reason: "already_provisioned" }],
    [{ ...ROW, status: "weird" }, VERIFIED, { ok: false, status: 409, reason: "state_changed" }],
    [ROW, null, { ok: false, status: 409, reason: "charge_unknown" }],
    [ROW, { chargeId: null }, { ok: false, status: 409, reason: "charge_unknown" }],
    [ROW, { chargeId: "trabc1234567", transient: true }, { ok: false, status: 503, reason: "verification_unavailable" }],
    [ROW, { chargeId: "trabc1234567", result: { ok: false, reason: "charge_refunded" } }, { ok: false, status: 409, reason: "charge_refunded" }],
    [ROW, { chargeId: "trabc1234567", result: { ok: false, reason: "amount_mismatch" } }, { ok: false, status: 409, reason: "amount_mismatch" }],
    [{ ...ROW, provision_attempts: 3 }, VERIFIED, { ok: false, status: 409, reason: "max_attempts" }],
    [ROW, VERIFIED, { ok: true, status: 200, reason: null }],
    [{ ...ROW, status: "pending" }, VERIFIED, { ok: true, status: 200, reason: null }]
  ];
  for (const [row, verification, expected] of cases) {
    assert.deepEqual(decideRetry(row, verification, 3), expected, JSON.stringify({ row, verification }));
  }
});

// ─── Refund parsing (shape of a real Openpay refunded charge, fake ids) ───────

const REFUNDED_CHARGE = {
  id: "trfakecharge0001",
  amount: 349.0,
  status: "completed",
  customer_id: "cusfake0001",
  refunds: [{ amount: 349.0, status: "completed", id: "trfakerefund0001" }],
  refund: { amount: 349.0, status: "completed", id: "trfakerefund0001" }
};

test("summarizeRefunds: reembolso total con refunds[] y refund duplicados se cuenta una vez", () => {
  assert.deepEqual(openPayService.summarizeRefunds(REFUNDED_CHARGE), { refunded_amount: 349, refunded: true });
});

test("summarizeRefunds: parcial, sin reembolsos, solo objeto refund, id repetido, no completados", () => {
  assert.deepEqual(openPayService.summarizeRefunds({ ...REFUNDED_CHARGE, refunds: [{ amount: 100, status: "completed", id: "r1" }], refund: undefined }), { refunded_amount: 100, refunded: false });
  assert.deepEqual(openPayService.summarizeRefunds({ id: "t", amount: 349, status: "completed" }), { refunded_amount: 0, refunded: false });
  assert.deepEqual(openPayService.summarizeRefunds({ id: "t", amount: 349, refund: { amount: 349, status: "completed", id: "r1" } }), { refunded_amount: 349, refunded: true });
  assert.deepEqual(openPayService.summarizeRefunds({ id: "t", amount: 349, refunds: [{ amount: 200, status: "completed", id: "r1" }, { amount: 200, status: "completed", id: "r1" }] }), { refunded_amount: 200, refunded: false });
  assert.deepEqual(openPayService.summarizeRefunds({ id: "t", amount: 349, refunds: [{ amount: 200, status: "completed", id: "r1" }, { amount: 149, status: "completed", id: "r2" }] }), { refunded_amount: 349, refunded: true });
  assert.deepEqual(openPayService.summarizeRefunds({ id: "t", amount: 349, refunds: [{ amount: 349, status: "in_progress", id: "r1" }] }), { refunded_amount: 0, refunded: false });
  assert.equal(openPayService.summarizeRefunds({ id: "t", amount: 349, refunds: [{ amount: 348.995, status: "completed", id: "r1" }] }).refunded, true, "tolerance 0.01");
});

test("evaluateChargeVerification: reembolso total es falla definitiva charge_refunded; parcial pasa", () => {
  const base = { id: "t", status: "completed", amount: 349, customerId: "cusfake0001" };
  assert.deepEqual(openPayService.evaluateChargeVerification({ ...base, refunded: true, refunded_amount: 349 }, { expectedCustomerId: "cusfake0001", expectedAmount: 349 }), { ok: false, reason: "charge_refunded" });
  assert.equal(openPayService.evaluateChargeVerification({ ...base, refunded: false, refunded_amount: 100 }, { expectedCustomerId: "cusfake0001", expectedAmount: 349 }).ok, true);
  // renewal expectation (no amount) is also blocked
  assert.equal(openPayService.evaluateChargeVerification({ ...base, refunded: true }, { expectedCustomerId: "cusfake0001", expectedAmount: null }).reason, "charge_refunded");
});

// ─── Shared stubs ────────────────────────────────────────────────────────────

let rows;           // pending_onboardings by order_id
let attemptsUpdates;
let provisionCalls;
let provisionResult;
let welcomeEmails;
let verifyImpl;
let refundMarks;    // params of markOnboardingRefunded UPDATEs
let auditInserts;   // params of audit_logs INSERTs
let mails;          // { to, subject } sent through the stubbed nodemailer
let failSubject;    // regexp: sendMail throws for matching subjects
const logs = [];

function resetState() {
  rows = new Map();
  attemptsUpdates = 0;
  provisionCalls = 0;
  provisionResult = { created: true, alreadyProvisioned: false, business: { id: 77 } };
  welcomeEmails = 0;
  refundMarks = [];
  auditInserts = [];
  mails = [];
  failSubject = null;
  verifyImpl = async () => ({ id: "trfakecharge0001", status: "completed", amount: 349, currency: "MXN", customerId: "cusfake0001", refunded: false, refunded_amount: 0 });
  logs.length = 0;
}

function fakeRow(overrides = {}) {
  return { order_id: "onb-1", status: "failed", amount: "349.00", openpay_customer_id: "cusfake0001", openpay_charge_id: "trfakecharge0001", provision_attempts: 0, provisioned_business_id: null, email: "dueno@ejemplo.test", owner_name: "Persona Prueba", business_name: "Negocio Prueba", plan_name: "Básico", ...overrides };
}

let server;
let baseUrl;
const originalConsole = { info: console.info, warn: console.warn, error: console.error };

test.before(async () => {
  resetState();
  for (const level of ["info", "warn", "error"]) console[level] = (...args) => logs.push(args.join(" "));
  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT order_id, status, amount")) {
      const row = rows.get(String(params[0]));
      return { rows: row ? [{ ...row }] : [] };
    }
    if (s.startsWith("UPDATE pending_onboardings SET provision_attempts = provision_attempts + 1")) {
      const row = rows.get(String(params[0]));
      if (!row || !["pending", "failed"].includes(row.status) || row.provision_attempts >= params[2]) return { rows: [] };
      attemptsUpdates += 1;
      row.provision_attempts += 1;
      row.openpay_charge_id = row.openpay_charge_id || params[1];
      return { rows: [{ provision_attempts: row.provision_attempts }] };
    }
    if (s.startsWith("UPDATE pending_onboardings SET status = 'failed', failure_reason = 'charge_refunded'")) {
      refundMarks.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("INSERT INTO audit_logs")) {
      auditInserts.push(params);
      return { rows: [{}] };
    }
    return { rows: [] };
  };
  nodemailer.createTransport = () => ({
    sendMail: async (message) => {
      if (failSubject && failSubject.test(message.subject)) throw new Error("smtp down");
      mails.push({ to: message.to, subject: message.subject });
    }
  });
  openPayService.verifyCharge = async (...args) => verifyImpl(...args);
  paymentProvisioningService.provisionBusinessFromOnboarding = async (_orderId, options) => {
    provisionCalls += 1;
    assert.deepEqual(options, { allowFailed: true });
    return provisionResult;
  };
  emailService.sendWelcomeEmail = async () => { welcomeEmails += 1; return true; };

  const app = express();
  app.set("trust proxy", true);
  app.use("/internal", internalProvisioningRoutes);
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  Object.assign(console, originalConsole);
  return new Promise((resolve) => server.close(resolve));
});

let ipCounter = 0;
function post(path, body, token = TOKEN, ip = `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body ?? {}));
    const headers = { "content-type": "application/json", "content-length": payload.length, "x-forwarded-for": ip };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request(`${baseUrl}${path}`, { method: "POST", headers }, (res) => {
      let raw = "";
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw || "null") }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const retry = (orderId = "onb-1", body = {}, token, ip) => post(`/internal/provisioning/${orderId}/retry`, body, token === undefined ? TOKEN : token, ip);

function assertNoPersonalData(value) {
  const raw = JSON.stringify(value);
  for (const secret of ["dueno@ejemplo.test", "Persona Prueba", "Negocio Prueba", "cusfake0001", "trfakecharge0001"]) {
    assert.equal(raw.includes(secret), false, `leaked ${secret}`);
  }
}

// ─── Route ───────────────────────────────────────────────────────────────────

test("retry: sin token o con token incorrecto 401", async () => {
  resetState();
  assert.equal((await retry("onb-1", {}, null)).status, 401);
  assert.equal((await retry("onb-1", {}, "otro")).status, 401);
  assert.equal(provisionCalls, 0);
});

test("retry: 404, already_provisioned y charge_id invalido", async () => {
  resetState();
  assert.deepEqual(await retry("onb-x"), { status: 404, body: { error: "not_found" } });
  rows.set("onb-1", fakeRow({ status: "provisioned", provisioned_business_id: 12 }));
  assert.deepEqual(await retry(), { status: 200, body: { result: "already_provisioned", welcome_email_sent: false, business_id: 12 } });
  rows.set("onb-1", fakeRow({ openpay_charge_id: null }));
  assert.deepEqual(await retry("onb-1", { charge_id: "bad id!" }), { status: 400, body: { error: "invalid_charge_id" } });
  assert.equal(provisionCalls, 0);
});

test("retry: charge_unknown sin cargo guardado ni en el body", async () => {
  resetState();
  rows.set("onb-1", fakeRow({ openpay_charge_id: null }));
  assert.deepEqual(await retry(), { status: 409, body: { error: "charge_unknown" } });
  assert.equal(attemptsUpdates, 0);
});

test("retry: reembolsado y monto distinto dan 409 sin contar intento", async () => {
  resetState();
  rows.set("onb-1", fakeRow());
  verifyImpl = async () => ({ id: "trfakecharge0001", status: "completed", amount: 349, customerId: "cusfake0001", refunded: true, refunded_amount: 349 });
  assert.deepEqual(await retry(), { status: 409, body: { error: "charge_refunded" } });
  verifyImpl = async () => ({ id: "trfakecharge0001", status: "completed", amount: 10, customerId: "cusfake0001", refunded: false, refunded_amount: 0 });
  assert.deepEqual(await retry(), { status: 409, body: { error: "amount_mismatch" } });
  assert.equal(attemptsUpdates, 0);
  assert.equal(provisionCalls, 0);
  // only the refunded one closes the row (pending or failed), with the verified charge id
  assert.deepEqual(refundMarks, [["onb-1", "trfakecharge0001", ["pending", "failed"]]]);
});

test("retry: max_attempts 409", async () => {
  resetState();
  rows.set("onb-1", fakeRow({ provision_attempts: 3 }));
  assert.deepEqual(await retry(), { status: 409, body: { error: "max_attempts" } });
  assert.equal(provisionCalls, 0);
});

test("retry: falla temporal de Openpay 503 sin contar intento", async () => {
  resetState();
  rows.set("onb-1", fakeRow());
  verifyImpl = async () => { throw Object.assign(new Error("OpenPay verify failed (network)"), { transient: true }); };
  assert.deepEqual(await retry(), { status: 503, body: { error: "verification_unavailable" } });
  assert.equal(attemptsUpdates, 0);
  assert.equal(rows.get("onb-1").provision_attempts, 0);
});

test("retry: exito con negocio nuevo cuenta un intento y envia la bienvenida", async () => {
  resetState();
  rows.set("onb-1", fakeRow({ openpay_charge_id: null }));
  const response = await retry("onb-1", { charge_id: "trfakecharge0001" });
  assert.deepEqual(response, { status: 200, body: { result: "provisioned", welcome_email_sent: true, business_id: 77 } });
  assert.equal(attemptsUpdates, 1);
  assert.equal(rows.get("onb-1").openpay_charge_id, "trfakecharge0001");
  assert.equal(welcomeEmails, 1);
  assertNoPersonalData(response.body);
  assertNoPersonalData(logs);
});

test("retry: vinculacion (repair) no envia bienvenida; reactivacion tampoco", async () => {
  resetState();
  rows.set("onb-1", fakeRow());
  provisionResult = { linked: true, created: false, alreadyProvisioned: false, business: { id: 55 } };
  assert.deepEqual(await retry(), { status: 200, body: { result: "linked", welcome_email_sent: false, business_id: 55 } });
  rows.set("onb-1", fakeRow());
  provisionResult = { reactivated: true, created: false, alreadyProvisioned: false, business: { id: 56 } };
  assert.deepEqual(await retry(), { status: 200, body: { result: "provisioned", welcome_email_sent: false, business_id: 56 } });
  assert.equal(welcomeEmails, 0);
});

test("retry: si el aprovisionamiento vuelve a fallar responde 500 provisioning_failed sin datos personales", async () => {
  resetState();
  rows.set("onb-1", fakeRow());
  paymentProvisioningService.provisionBusinessFromOnboarding = async () => { throw new Error('Business "Negocio Prueba" already exists'); };
  const response = await retry();
  assert.deepEqual(response, { status: 500, body: { error: "provisioning_failed" } });
  assertNoPersonalData(logs);
  paymentProvisioningService.provisionBusinessFromOnboarding = async () => { provisionCalls += 1; return provisionResult; };
});

test("retry: un correo de bienvenida que falla reporta false y queda en audit_logs con el order_id", async () => {
  resetState();
  rows.set("onb-1", fakeRow());
  emailService.sendWelcomeEmail = async () => false;
  const response = await retry();
  assert.deepEqual(response, { status: 200, body: { result: "provisioned", welcome_email_sent: false, business_id: 77 } });
  assert.equal(auditInserts.length, 1);
  assert.equal(auditInserts[0][0], 77);
  assert.equal(auditInserts[0][3], "welcome_email_failed");
  assert.deepEqual(JSON.parse(auditInserts[0][9]), { order_id: "onb-1", source: "retry" });
  assertNoPersonalData(auditInserts);
  // a throwing stub is handled the same way
  emailService.sendWelcomeEmail = async () => { throw new Error("smtp down"); };
  assert.equal((await retry()).body.welcome_email_sent, false);
  assert.equal(auditInserts.length, 2);
  emailService.sendWelcomeEmail = async () => { welcomeEmails += 1; return true; };
});

test("retry: limite de 10 por minuto por IP (429)", async () => {
  resetState();
  const statuses = [];
  for (let i = 0; i < 11; i += 1) statuses.push((await retry("onb-x", {}, TOKEN, "10.9.9.9")).status);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(404));
  assert.equal(statuses[10], 429);
});

// ─── Webhook: refunded charge on both paths ──────────────────────────────────

function callWebhook(body) {
  return new Promise((resolve) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    handleWebhook({ headers: {}, body }, res, (e) => resolve({ code: 500, err: e }));
  });
}

let webhookProvisions = 0;

test("webhook alta: cargo reembolsado responde 200 charge_not_verified, no aprovisiona y cierra la fila como charge_refunded", async () => {
  resetState();
  webhookProvisions = 0;
  const writes = [];
    const pending = fakeRow({ status: "pending", openpay_charge_id: null });
  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^(UPDATE|INSERT)/.test(s)) writes.push({ sql: s.slice(0, 90), params });
    if (s.startsWith("SELECT * FROM pending_onboardings WHERE order_id")) { webhookProvisions += 1; return { rows: [] }; }
    if (s.includes("FROM pending_onboardings WHERE openpay_customer_id")) return { rows: [pending] };
    return { rows: [] };
  };
  verifyImpl = async () => ({ id: "trfakecharge0001", status: "completed", amount: 349, customerId: "cusfake0001", ...openPayService.summarizeRefunds(REFUNDED_CHARGE) });
  const response = await callWebhook({ type: "charge.succeeded", transaction: { id: "trfakecharge0001", customer_id: "cusfake0001", amount: 349, customer: {} } });
  assert.deepEqual(response, { code: 200, body: { received: true, warning: "charge_not_verified" } });
  assert.equal(webhookProvisions, 0);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].sql.startsWith("UPDATE pending_onboardings SET status = 'failed', failure_reason = 'charge_refunded'"));
  assert.deepEqual(writes[0].params, ["onb-1", "trfakecharge0001", ["pending"]]);
  assert.ok(logs.some((line) => line.includes("reason=charge_refunded")));
});

test("webhook renovacion: cargo reembolsado no registra pago ni adelanta la suscripcion", async () => {
  resetState();
  let advanced = 0;
  const writes = [];
  subscriptionService.registerBusinessSubscriptionPayment = async () => { advanced += 1; };
  pool.connect = async () => ({ query: async (sql) => { writes.push(sql); return { rows: [] }; }, release() {} });
  pool.query = async (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.includes("FROM business_subscriptions WHERE openpay_customer_id = $1")) return { rows: [{ business_id: 5 }] };
    if (s.includes("SELECT openpay_customer_id FROM business_subscriptions")) return { rows: [{ openpay_customer_id: "cusfake0001" }] };
    if (/^(UPDATE|INSERT)/.test(s)) writes.push(s);
    return { rows: [] };
  };
  verifyImpl = async () => ({ id: "trfakecharge0002", status: "completed", amount: 349, customerId: "cusfake0001", refunded: true, refunded_amount: 349 });
  const response = await callWebhook({ type: "charge.succeeded", transaction: { id: "trfakecharge0002", customer_id: "cusfake0001", amount: 349, customer: {} } });
  assert.deepEqual(response, { code: 200, body: { received: true, warning: "charge_not_verified" } });
  assert.equal(advanced, 0);
  assert.deepEqual(writes, []);
});

test("webhook: reembolso parcial no bloquea y solo deja una linea con order_id", async () => {
  resetState();
  webhookProvisions = 0;
    const pending = fakeRow({ status: "pending", openpay_charge_id: null });
  pool.query = async (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT * FROM pending_onboardings WHERE order_id")) { webhookProvisions += 1; return { rows: [] }; }
    if (s.includes("FROM pending_onboardings WHERE openpay_customer_id")) return { rows: [pending] };
    return { rows: [] };
  };
  verifyImpl = async () => ({ id: "trfakecharge0001", status: "completed", amount: 349, customerId: "cusfake0001", refunded: false, refunded_amount: 100 });
  const response = await callWebhook({ type: "charge.succeeded", transaction: { id: "trfakecharge0001", customer_id: "cusfake0001", amount: 349, customer: {} } });
  assert.equal(response.code, 200);
  assert.equal(webhookProvisions, 1);
  assert.ok(logs.some((line) => line === "[OPENPAY-WEBHOOK] Partial refund on verified charge: order_id=onb-1, business_id=-"));
  assertNoPersonalData(logs.filter((line) => line.includes("Partial refund")));
});

// ─── Webhook: refund lifecycle, charge.refunded, reactivation emails ─────────

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("webhook alta: cargo reembolsado de otro cliente no cierra la fila (customer_mismatch)", async () => {
  resetState();
  const writes = [];
  const pending = fakeRow({ status: "pending", openpay_charge_id: null });
  pool.query = async (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^(UPDATE|INSERT)/.test(s)) writes.push(s);
    if (s.includes("FROM pending_onboardings WHERE openpay_customer_id")) return { rows: [pending] };
    return { rows: [] };
  };
  verifyImpl = async () => ({ id: "trfakecharge0009", status: "completed", amount: 349, customerId: "cusotro0009", refunded: true, refunded_amount: 349 });
  const response = await callWebhook({ type: "charge.succeeded", transaction: { id: "trfakecharge0009", customer_id: "cusfake0001", amount: 349, customer: {} } });
  assert.deepEqual(response, { code: 200, body: { received: true, warning: "charge_not_verified" } });
  assert.deepEqual(writes, []);
  assert.ok(logs.some((line) => line.includes("reason=customer_mismatch")));
});

test("webhook: cargo verificado para fila failed/charge_refunded no aprovisiona y pasa a charge_after_refund", async () => {
  resetState();
  const writes = [];
  let connects = 0;
  const refundedRow = fakeRow({ status: "failed", failure_reason: "charge_refunded", openpay_charge_id: "trfakecharge0001" });
  pool.connect = async () => { connects += 1; throw new Error("no provisioning expected"); };
  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^(UPDATE|INSERT)/.test(s)) writes.push({ sql: s.slice(0, 70), params });
    if (s.includes("FROM pending_onboardings WHERE openpay_customer_id")) return { rows: [refundedRow] };
    return { rows: [] };
  };
  verifyImpl = async () => ({ id: "trfakecharge0002", status: "completed", amount: 349, customerId: "cusfake0001", refunded: false, refunded_amount: 0 });
  const response = await callWebhook({ type: "charge.succeeded", transaction: { id: "trfakecharge0002", customer_id: "cusfake0001", amount: 349, customer: {} } });
  assert.deepEqual(response, { code: 200, body: { received: true } });
  assert.equal(connects, 0);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].sql.startsWith("UPDATE pending_onboardings SET failure_reason = 'charge_after_refund'"));
  assert.deepEqual(writes[0].params, ["onb-1", "trfakecharge0002"]);
  assert.equal(mails.length, 0);
});

test("webhook: charge.refunded responde 200, solo log, sin consultas, escrituras ni correos", async () => {
  resetState();
  let queries = 0;
  pool.query = async () => { queries += 1; return { rows: [] }; };
  pool.connect = async () => { throw new Error("no writes expected"); };
  const response = await callWebhook({ type: "charge.refunded", transaction: { id: "trfakecharge0001", order_id: "onb-1", customer_id: "cusfake0001", amount: 349, customer: {} } });
  assert.deepEqual(response, { code: 200, body: { received: true } });
  assert.equal(queries, 0);
  assert.equal(mails.length, 0);
  // Not in the handled-events list (openPayController.js): only the "Event received" line is logged.
  assert.deepEqual(logs, ["[OPENPAY-WEBHOOK] Event received: charge.refunded"]);
});

test("webhook reactivacion: el cliente recibe solo el correo de reactivacion; se conserva el aviso interno", async () => {
  resetState();
  const pending = fakeRow({ status: "pending", openpay_charge_id: null, pos_type: "Tienda", plan_type: "monthly" });
  pool.query = async (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT * FROM pending_onboardings WHERE order_id")) return { rows: [pending] };
    if (s.includes("FROM pending_onboardings WHERE openpay_customer_id")) return { rows: [pending] };
    return { rows: [] };
  };
  pool.connect = async () => ({
    query: async (sql) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("FOR UPDATE")) return { rows: [{ status: "pending" }] };
      if (s.includes("JOIN business_subscriptions bs ON bs.business_id = u.business_id")) {
        return { rows: [{ user_id: 9, business_id: 5, full_name: "Persona Prueba" }] };
      }
      return { rows: [] };
    },
    release() {}
  });
  verifyImpl = async () => ({ id: "trfakecharge0001", status: "completed", amount: 349, customerId: "cusfake0001", refunded: false, refunded_amount: 0 });
  const response = await callWebhook({ type: "charge.succeeded", transaction: { id: "trfakecharge0001", customer_id: "cusfake0001", amount: 349, customer: {} } });
  await flush();
  assert.deepEqual(response, { code: 200, body: { received: true } });
  const toCustomer = mails.filter((mail) => mail.to === "dueno@ejemplo.test");
  assert.equal(toCustomer.length, 1, JSON.stringify(mails));
  assert.ok(!/Bienvenido/.test(toCustomer[0].subject));
  assert.equal(mails.filter((mail) => mail.to === "ankodemx@gmail.com" && /^Nueva compra/.test(mail.subject)).length, 1);
});

// ─── Welcome email helpers ───────────────────────────────────────────────────

test("sendWelcomeEmail devuelve true/false sin lanzar; el aviso interno sale aunque falle el del cliente", async () => {
  resetState();
  assert.equal(await realSendWelcomeEmail("dueno@ejemplo.test", { planName: "Básico", amount: 349 }), true);
  assert.equal(mails.length, 2);
  mails.length = 0;
  failSubject = /Bienvenido/;
  assert.equal(await realSendWelcomeEmail("dueno@ejemplo.test", { planName: "Básico", amount: 349 }), false);
  assert.deepEqual(mails.map((mail) => mail.to), ["ankodemx@gmail.com"]);
});

test("recordWelcomeEmailFailure: audit_logs con order_id; nunca lanza aunque falle la BD", async () => {
  resetState();
  const inserts = [];
  pool.query = async (sql, params) => { inserts.push(params); return { rows: [{}] }; };
  await recordWelcomeEmailFailure(77, "onb-1", "webhook");
  assert.equal(inserts.length, 1);
  assert.deepEqual(JSON.parse(inserts[0][9]), { order_id: "onb-1", source: "webhook" });
  pool.query = async () => { throw new Error("db down"); };
  await recordWelcomeEmailFailure(77, "onb-1", "webhook");
  await recordWelcomeEmailFailure(null, "onb-1", "webhook");
  assert.ok(logs.some((line) => line === "[PROVISIONING] Could not audit welcome email failure for order_id=onb-1"));
});
