// Pure decision for charge.succeeded webhooks (openPayService.evaluateChargeVerification).
// No network, no database.
// Run with: node --test src/utils/openPayChargeVerification.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");

const { evaluateChargeVerification } = require("../services/openPayService");

const CHARGE = { id: "tr_123", status: "completed", amount: 349, currency: "MXN", customerId: "cus_abc" };

test("cargo verificado: completado, mismo cliente y mismo monto", () => {
  assert.deepEqual(evaluateChargeVerification(CHARGE, { expectedCustomerId: "cus_abc", expectedAmount: 349 }), { ok: true, reason: null });
  // amount stored as NUMERIC comes back from pg as a string
  assert.equal(evaluateChargeVerification(CHARGE, { expectedCustomerId: "cus_abc", expectedAmount: "349.00" }).ok, true);
});

test("renovacion sin monto esperado: solo estado y cliente", () => {
  assert.equal(evaluateChargeVerification(CHARGE, { expectedCustomerId: "cus_abc", expectedAmount: null }).ok, true);
  assert.equal(evaluateChargeVerification(CHARGE, { expectedCustomerId: "cus_abc" }).ok, true);
});

test("cargo inexistente: charge_not_found", () => {
  assert.equal(evaluateChargeVerification(null, { expectedCustomerId: "cus_abc" }).reason, "charge_not_found");
  assert.equal(evaluateChargeVerification({ ...CHARGE, id: null }, { expectedCustomerId: "cus_abc" }).reason, "charge_not_found");
});

test("estado distinto de completed: status_not_completed", () => {
  for (const status of ["in_progress", "failed", "cancelled", "refunded", "chargeback_pending", null]) {
    assert.equal(evaluateChargeVerification({ ...CHARGE, status }, { expectedCustomerId: "cus_abc", expectedAmount: 349 }).reason, "status_not_completed", String(status));
  }
});

test("cliente distinto o sin cliente esperado", () => {
  assert.equal(evaluateChargeVerification(CHARGE, { expectedCustomerId: "cus_otro", expectedAmount: 349 }).reason, "customer_mismatch");
  assert.equal(evaluateChargeVerification({ ...CHARGE, customerId: null }, { expectedCustomerId: "cus_abc" }).reason, "customer_mismatch");
  assert.equal(evaluateChargeVerification(CHARGE, { expectedCustomerId: null, expectedAmount: 349 }).reason, "missing_expected_customer");
});

test("monto distinto: amount_mismatch (tolerancia menor a un centavo)", () => {
  assert.equal(evaluateChargeVerification(CHARGE, { expectedCustomerId: "cus_abc", expectedAmount: 10 }).reason, "amount_mismatch");
  assert.equal(evaluateChargeVerification(CHARGE, { expectedCustomerId: "cus_abc", expectedAmount: 349.01 }).reason, "amount_mismatch");
  assert.equal(evaluateChargeVerification({ ...CHARGE, amount: null }, { expectedCustomerId: "cus_abc", expectedAmount: 349 }).reason, "amount_mismatch");
  assert.equal(evaluateChargeVerification({ ...CHARGE, amount: 349.004 }, { expectedCustomerId: "cus_abc", expectedAmount: 349 }).ok, true);
});
