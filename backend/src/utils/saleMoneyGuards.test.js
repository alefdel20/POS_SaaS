// Run with: node --test src/utils/saleMoneyGuards.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db/pool");
const { createSale } = require("../services/saleService");

const product = { id: 1, name: "Bistec", price: "128.20", cost_price: "128.20", stock: "10", is_active: true, status: "activo", unidad_de_venta: "kg", liquidation_price: null };
pool.connect = async () => ({
  query: async (sql) => ({ rows: /FROM products/.test(sql) ? [product] : [] }),
  release() {}
});
const user = { id: 1, business_id: 7, role: "cajero", pos_type: "Tienda" };
const sell = (change) => createSale({ items: [{ product_id: 1, quantity: 1 }], ...change }, user);

test("montos con centavos como 128.20 pasan; un sexto decimal no", async () => {
  // Llega a comparar contra el total: precio, costo y efectivo ya se aceptaron.
  await assert.rejects(sell({ payment_method: "cash", cash_received: 128.19 }), /must cover the sale total/);
  await assert.rejects(sell({ payment_method: "cash", cash_received: 128.200001 }), /cannot exceed 5 decimals/);
});

test("el anticipo no puede ser mayor al total", async () => {
  await assert.rejects(sell({ payment_method: "credit", customer: { name: "Ana" }, initial_payment: 128.21 }), /anticipo no puede ser mayor/);
});
