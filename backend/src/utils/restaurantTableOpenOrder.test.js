// Run with: node --test src/utils/restaurantTableOpenOrder.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db/pool");
const { updateTable, updateTableStatus, updateZone, openOrder } = require("../services/restaurantService");

function stub(openOrders) {
  const log = [];
  pool.connect = async () => ({
    query: async (sql) => {
      log.push(sql);
      if (/o\.order_number, t\.name/.test(sql)) return { rows: openOrders };
      return { rows: [{ id: 5, status: "available", zone_id: 2, cnt: "0" }] };
    },
    release() {}
  });
  return log;
}
const blocked = (error) => error.statusCode === 409 && /cuenta abierta \(REST-1\)/.test(error.message);

test("con cuenta abierta la mesa no se libera, desactiva ni recibe otra orden", async () => {
  const attempts = [
    ...["available", "reserved", "cleaning"].map((status) => () => updateTableStatus(7, 5, status)),
    () => updateTable(7, 5, { is_active: false }),
    () => updateTable(7, 5, { is_active: "false" }),
    () => updateTable(7, 5, { is_active: 0 }),
    () => updateZone(7, 2, { is_active: false }),
    () => openOrder(7, 5, {}, 1)
  ];
  for (const attempt of attempts) {
    const log = stub([{ order_number: "REST-1", table_name: "M1" }]);
    await assert.rejects(attempt(), blocked);
    assert.equal(log.at(-1), "ROLLBACK");
    assert.ok(!log.some((sql) => /^\s*(UPDATE|INSERT)/.test(sql)));
  }
});

test("sin cuenta abierta, o al editar solo el nombre, todo sigue igual", async () => {
  stub([]);
  await updateTableStatus(7, 5, "available");
  await updateTable(7, 5, { is_active: false });
  await openOrder(7, 5, {}, 1);
  stub([{ order_number: "REST-1", table_name: "M1" }]);
  await updateTable(7, 5, { name: "Terraza 1" });
});
