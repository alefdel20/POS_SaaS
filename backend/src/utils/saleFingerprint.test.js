// Run with: node --test src/utils/saleFingerprint.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSaleFingerprint } = require("../services/saleService");

const base = {
  payment_method: "cash", cash_received: 200, initial_payment: 0,
  items: [{ product_id: 1, quantity: 2, unit_price: 10 }, { kit_id: 3, quantity: 1 }]
};
const same = (change) => assert.equal(buildSaleFingerprint({ ...base, ...change }), buildSaleFingerprint(base));
const differs = (change) => assert.notEqual(buildSaleFingerprint({ ...base, ...change }), buildSaleFingerprint(base));

test("el mismo cobro da la misma huella", () => {
  same({});
  same({ cash_received: 500 });
  same({ items: [...base.items].reverse() });
  same({ sale_type: "ticket", items: [{ product_id: "1", quantity: "2", unit_price: "10" }, { kit_id: 3, quantity: 1 }] });
});

test("cambiar carrito o pago cambia la huella", () => {
  differs({ payment_method: "card" });
  differs({ initial_payment: 5 });
  differs({ customer: { name: "Ana" } });
  differs({ cart_discount_type: "fixed", cart_discount_value: 5 });
  differs({ prescription_id: 9 });
  differs({ sale_type: "invoice" });
  differs({ items: [base.items[0]] });
  differs({ items: [{ ...base.items[0], quantity: 3 }, base.items[1]] });
  differs({ items: [{ ...base.items[0], unit_price: 11 }, base.items[1]] }); // monto de consulta capturado
  differs({ items: [{ product_id: 3, quantity: 2, unit_price: 10 }, { kit_id: 1, quantity: 1 }] });
});
