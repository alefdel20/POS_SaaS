// Run with: node --test src/utils/paymentFingerprint.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPaymentFingerprint, findPaymentByIdempotencyKey } = require("../services/restaurantService");

const pay = (amount, payment_method = "cash", extra = {}) => ({ amount, payment_method, ...extra });
const base = buildPaymentFingerprint(7, [pay(50)]);

test("la huella solo cambia con cuenta, monto, metodo o propina", () => {
  assert.equal(buildPaymentFingerprint("7", [pay("50.00", "cash", { tip_amount: 0, notes: "x" })]), base);
  for (const other of [
    buildPaymentFingerprint(8, [pay(50)]), buildPaymentFingerprint(7, [pay(51)]), buildPaymentFingerprint(7, [pay(50, "card")]),
    buildPaymentFingerprint(7, [pay(50, "cash", { tip_amount: 5 })]), buildPaymentFingerprint(7, [pay(50), pay(50)])
  ]) assert.notEqual(other, base);
});

test("misma llave: mismo pago lo devuelve sin la huella, otro pago lanza 409", async () => {
  const client = (rows) => ({ query: async () => ({ rows }) });
  const row = { id: 1, order_id: 7, amount: "50.00", payment_method: "cash", idempotency_hash: base };
  assert.equal(await findPaymentByIdempotencyKey(client([]), 1, "k", base), null);
  const found = await findPaymentByIdempotencyKey(client([row]), 1, "k", base);
  assert.equal(found.id, 1);
  assert.ok(!("idempotency_hash" in found));
  await assert.rejects(findPaymentByIdempotencyKey(client([row]), 1, "k", "otra"),
    (error) => error.statusCode === 409 && error.details.code === "PAYMENT_KEY_CONFLICT" && error.details.payment.id === 1);
});
