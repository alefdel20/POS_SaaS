// Pure checks of the cash-register session helpers in dailyCutService.js
// (no database). Run with: node --test src/utils/cashRegisterSession.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");

const { canCreateManualCut, parseCloseCashRegisterPayload } = require("../services/dailyCutService");

test("corte manual: superusuario, admin, gerente y cajero (y sus alias) pueden; el resto no", () => {
  for (const role of ["superusuario", "superadmin", "admin", "gerente", "cajero", "cashier"]) {
    assert.equal(canCreateManualCut(role), true, role);
  }
  for (const role of ["clinico", "soporte", "", null, undefined]) {
    assert.equal(canCreateManualCut(role), false, String(role));
  }
});

test("cerrar caja: sin cuerpo, closing_amount y notes quedan en null", () => {
  assert.deepEqual(parseCloseCashRegisterPayload(), { closingAmount: null, notes: null });
  assert.deepEqual(parseCloseCashRegisterPayload({}), { closingAmount: null, notes: null });
  assert.deepEqual(parseCloseCashRegisterPayload({ closing_amount: null, notes: null }), { closingAmount: null, notes: null });
  assert.deepEqual(parseCloseCashRegisterPayload({ closing_amount: "", notes: "   " }), { closingAmount: null, notes: null });
});

test("cerrar caja: closing_amount numerico >= 0, tambien como texto", () => {
  assert.equal(parseCloseCashRegisterPayload({ closing_amount: 0 }).closingAmount, 0);
  assert.equal(parseCloseCashRegisterPayload({ closing_amount: 1250.5 }).closingAmount, 1250.5);
  assert.equal(parseCloseCashRegisterPayload({ closing_amount: "300" }).closingAmount, 300);
});

test("cerrar caja: closing_amount negativo, no numerico o de otro tipo da 400", () => {
  for (const closing_amount of [-1, "-0.01", "abc", NaN, Infinity, true, {}, []]) {
    assert.throws(() => parseCloseCashRegisterPayload({ closing_amount }), (error) => error.statusCode === 400, String(closing_amount));
  }
});

test("cerrar caja: notes se recorta y se limita a 500 caracteres; si no es texto da 400", () => {
  assert.equal(parseCloseCashRegisterPayload({ notes: "  Faltaron $20  " }).notes, "Faltaron $20");
  assert.equal(parseCloseCashRegisterPayload({ notes: "x".repeat(800) }).notes.length, 500);
  for (const notes of [123, true, {}, ["a"]]) {
    assert.throws(() => parseCloseCashRegisterPayload({ notes }), (error) => error.statusCode === 400, JSON.stringify(notes));
  }
});
