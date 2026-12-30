// Run with: node --test src/utils/restaurantCancelItem.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db/pool");
const { updateItemStatus, closeOrder } = require("../services/restaurantService");

function stub({ order = {}, item = {}, remaining = 0, paid = 0 } = {}) {
  const log = [];
  pool.connect = async () => ({
    query: async (sql) => {
      log.push(sql);
      if (/FROM restaurant_orders/.test(sql)) return { rows: [{ id: 1, opened_by: 3, status: "bill_requested", ...order }] };
      if (/AS remaining/.test(sql)) return { rows: [{ remaining: String(remaining), paid: String(paid) }] };
      if (/AS last_method/.test(sql)) return { rows: [{ paid: "0", non_cash: "0", last_method: null }] };
      if (/AS total/.test(sql)) return { rows: [{ total: "0" }] };
      return { rows: [{ id: 9, status: "sent", product_name: "Taco", ...item }] };
    },
    release() {}
  });
  return log;
}
const cancel = (actorId = 3, role = "cajero") => updateItemStatus(7, 1, 9, "cancelled", actorId, role);
const status = (code) => (error) => error.statusCode === code;

test("otro cajero no cancela platillos ajenos; gerente si, y queda en bitacora", async () => {
  stub();
  await assert.rejects(cancel(4), status(403));
  const log = stub({ remaining: 50 });
  await cancel(4, "gerente");
  assert.ok(log.some((sql) => /INSERT INTO audit_logs/.test(sql)));
  assert.equal(log.at(-1), "COMMIT");
});

test("lo pagado es el piso de la cuenta: igual se permite, por debajo no", async () => {
  stub({ remaining: 50, paid: 50 });
  await assert.doesNotReject(cancel());
  stub({ remaining: 49.99, paid: 50 });
  await assert.rejects(cancel(), status(409));
});

test("no se cancela en cuenta cerrada, ni se revive un platillo cancelado", async () => {
  stub({ order: { status: "paid" } });
  await assert.rejects(cancel(), status(409));
  stub({ item: { status: "cancelled" } });
  await assert.rejects(updateItemStatus(7, 1, 9, "sent", 3, "cajero"), status(409));
});

test("cerrar sin pagos nuevos exige pagos previos", async () => {
  stub();
  await assert.rejects(closeOrder(7, 1, [], 3, "cajero", null), /no tiene pagos registrados/);
});
