// Regresion P1: GET /profile no debe exponer datos bancarios ni de terminal
// (bank_*, card_*) a gerente, cajero ni clinico; solo admin y superusuario.
// pool.query es un fake en memoria y el resumen de suscripcion es un stub.
//
// Run with: node --test src/utils/profileBankingByRole.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../db/pool");
const businessSubscriptionService = require("../services/businessSubscriptionService");

// profileService desestructura getBusinessSubscriptionSummary al cargarse.
businessSubscriptionService.getBusinessSubscriptionSummary = async () => null;
const profileService = require("../services/profileService");

const PROFILE = {
  id: 1,
  business_id: 6,
  profile_key: "default",
  bank_name: "Banco Prueba",
  bank_clabe: "012345678901234567",
  bank_beneficiary: "Negocio Prueba SA",
  general_settings: { card_terminal: "TERM-001", card_bank: "Banco Terminal", card_instructions: "Pasar tarjeta", card_commission: 3.5 }
};

pool.query = async (sql, params = []) => {
  if (/FROM company_profiles/.test(sql)) return { rows: params[0] === 6 ? [PROFILE] : [] };
  throw new Error(`SQL no esperado en la prueba: ${sql.slice(0, 80)}`);
};

const SENSITIVE_FIELDS = ["bank_clabe", "bank_name", "bank_beneficiary", "card_terminal", "card_bank", "card_instructions", "card_commission"];

test("GET /profile: gerente, cajero y clinico no reciben bank_* ni card_*", async () => {
  for (const role of ["gerente", "cajero", "clinico"]) {
    const profile = await profileService.getProfile({ id: 500, business_id: 6, role });
    for (const field of SENSITIVE_FIELDS) {
      assert.equal(field in profile, false, `${role} recibio ${field}`);
    }
  }
});

test("GET /profile: admin y superusuario si reciben bank_* y card_*", async () => {
  for (const role of ["admin", "superusuario"]) {
    const profile = await profileService.getProfile({ id: 500, business_id: 6, role });
    assert.equal(profile.bank_name, "Banco Prueba", role);
    assert.equal(profile.bank_clabe, "012345678901234567", role);
    assert.equal(profile.bank_beneficiary, "Negocio Prueba SA", role);
    assert.equal(profile.card_terminal, "TERM-001", role);
    assert.equal(profile.card_bank, "Banco Terminal", role);
    assert.equal(profile.card_instructions, "Pasar tarjeta", role);
    assert.equal(profile.card_commission, 3.5, role);
  }
});
