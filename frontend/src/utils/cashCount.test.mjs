// Run with: node --experimental-strip-types --test src/utils/cashCount.test.mjs   (from frontend/)
import test from "node:test";
import assert from "node:assert/strict";
import { computeCashCount } from "./cashCount.ts";

test("esperado = fondo inicial + efectivo neto del dia", () => {
  assert.deepEqual(computeCashCount(500, 1200, 1700), { expected: 1700, difference: 0 });
});

test("sin sesion de caja (fondo 0 o ausente) el esperado es solo cash_real", () => {
  assert.deepEqual(computeCashCount(0, 350, 300), { expected: 350, difference: -50 });
  assert.deepEqual(computeCashCount(undefined, 350, 400), { expected: 350, difference: 50 });
});

test("cash_real negativo (gastos en efectivo mayores a lo cobrado) resta del fondo", () => {
  assert.deepEqual(computeCashCount(1000, -250, 750), { expected: 750, difference: 0 });
});

test("redondea a centavos: un conteo que cuadra da diferencia exactamente 0", () => {
  assert.deepEqual(computeCashCount(0.1, 0.2, 0.3), { expected: 0.3, difference: 0 });
});
