// Run with: node --test src/utils/consultationDoubleCharge.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const { lockCheckoutForSale } = require("../services/prescriptionCheckoutRequestService");

function check({ existing = [], request, requestId = null, chargesConsultation = true }) {
  const client = {
    query: async (sql) => {
      if (/FROM consultations/.test(sql)) return { rows: [{ id: 9 }] };
      if (/LEFT JOIN sales/.test(sql)) return { rows: existing };
      return { rows: request ? [request] : [] };
    }
  };
  return lockCheckoutForSale({ client, businessId: 7, requestId, consultationId: 9, chargesConsultation });
}
const conflict = (pattern) => (error) => error.statusCode === 409 && pattern.test(error.message);
const charged = { id: 1, status: "completed", sale_id: 40 };
const pending = { id: 2, status: "pending", consultation_id: 9 };

test("cobro directo: no si ya se cobro o si esta en caja", async () => {
  await assert.rejects(check({ existing: [charged] }), conflict(/ya se cobró en la venta #40/));
  await assert.rejects(check({ existing: [pending] }), conflict(/ya está en caja/));
  assert.equal(await check({}), null);
  // Surtir solo medicamentos despues de cobrar la consulta sigue permitido.
  assert.equal(await check({ existing: [charged], chargesConsultation: false }), null);
});

test("cobro desde caja: solo una solicitud pendiente, y no si la consulta ya se cobro por otra", async () => {
  assert.equal(await check({ existing: [pending], request: pending, requestId: 2 }), pending);
  await assert.rejects(check({ existing: [charged, pending], request: pending, requestId: 2 }), conflict(/venta #40/));
  await assert.rejects(check({ request: { ...pending, status: "completed", sale_id: 41 }, requestId: 2 }), conflict(/venta #41/));
  await assert.rejects(check({ request: { ...pending, status: "cancelled" }, requestId: 2 }), conflict(/cancelada/));
});
