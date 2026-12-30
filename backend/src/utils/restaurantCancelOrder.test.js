// Run with: node --test src/utils/restaurantCancelOrder.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db/pool");
const { cancelOrder } = require("../services/restaurantService");

function stub({ order = { id: 1, table_id: 5, opened_by: 3 }, total = 0, payments = 0 } = {}) {
  const log = [];
  pool.connect = async () => ({
    query: async (sql) => {
      log.push(sql);
      if (/FOR UPDATE/.test(sql)) return { rows: order ? [order] : [] };
      return { rows: /AS payments/.test(sql) ? [{ total: String(total), payments: String(payments) }] : [] };
    },
    release() {}
  });
  return log;
}
const status = (code) => (error) => error.statusCode === code;

test("una cuenta en $0 se cancela y libera la mesa sin borrar la orden", async () => {
  const log = stub();
  assert.equal(await cancelOrder(7, 1, 3, "cajero"), 5);
  assert.ok(log.some((sql) => /UPDATE restaurant_tables t\s+SET status = COALESCE/.test(sql)));
  assert.ok(!log.some((sql) => /DELETE/.test(sql)));
  assert.equal(log.at(-1), "COMMIT");
});

test("no se cancela con importe por cobrar, con pagos, ajena o ya cerrada", async () => {
  stub({ total: 80 });
  await assert.rejects(cancelOrder(7, 1, 3, "cajero"), status(400));
  stub({ payments: 1 });
  await assert.rejects(cancelOrder(7, 1, 3, "cajero"), status(409));
  stub();
  await assert.rejects(cancelOrder(7, 1, 4, "cajero"), status(403));
  stub({ order: null });
  await assert.rejects(cancelOrder(7, 1, 3, "cajero"), status(404));
});
