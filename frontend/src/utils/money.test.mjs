// Run with: node --experimental-strip-types --test src/utils/money.test.mjs   (from frontend/)
import test from "node:test";
import assert from "node:assert/strict";
import { roundMoney, sumLines } from "./money.ts";

test("venta por kilo: el pago exacto en centavos cubre el total", () => {
  assert.equal(roundMoney(sumLines([{ price: 189.9, quantity: 0.755 }])), 143.37);
});

test("la suma de renglones no arrastra residuos de punto flotante", () => {
  assert.equal(sumLines([{ price: 0.1, quantity: 1 }, { price: 0.2, quantity: 1 }]), 0.3);
  assert.equal(sumLines([]), 0);
});
