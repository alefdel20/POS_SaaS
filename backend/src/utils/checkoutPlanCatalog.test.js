// resolveCheckoutPlan (businessSubscriptionService.js): server-side plan catalog for checkout.
// Env is injected through the third parameter. No network, no database.
// Run with: node --test src/utils/checkoutPlanCatalog.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");

const { resolveCheckoutPlan, PLAN_CATALOG } = require("../services/businessSubscriptionService");

const ENV = {
  OPENPAY_PLAN_ID_BASICO: "plan_basico_m",
  OPENPAY_PLAN_ID_PREMIUM: "plan_premium_m",
  OPENPAY_PLAN_ID_ENTERPRISE: "plan_enterprise_m",
  OPENPAY_PLAN_ID_BASICO_ANUAL: "plan_basico_y",
  OPENPAY_PLAN_ID_PREMIUM_ANUAL: "plan_premium_y",
  OPENPAY_PLAN_ID_ENTERPRISE_ANUAL: "plan_enterprise_y",
  OPENPAY_PLAN_ID_BASICO_TEST: "plan_test_should_never_be_used"
};

function rejectsWith(statusCode, fn, label) {
  assert.throws(fn, (error) => error.statusCode === statusCode, label);
}

test("mensual: precio y plan de Openpay salen del catalogo", () => {
  assert.deepEqual(resolveCheckoutPlan("basico", "monthly", ENV), { key: "basico", plan_name: "Básico", amount: 349, openpayPlanId: "plan_basico_m" });
  assert.deepEqual(resolveCheckoutPlan("premium", "monthly", ENV), { key: "premium", plan_name: "Premium", amount: 699, openpayPlanId: "plan_premium_m" });
  assert.deepEqual(resolveCheckoutPlan("enterprise", "monthly", ENV), { key: "enterprise", plan_name: "Enterprise", amount: 999, openpayPlanId: "plan_enterprise_m" });
});

test("anual: 10 mensualidades y el plan _ANUAL", () => {
  assert.deepEqual(resolveCheckoutPlan("basico", "yearly", ENV), { key: "basico", plan_name: "Básico", amount: 3490, openpayPlanId: "plan_basico_y" });
  assert.equal(resolveCheckoutPlan("premium", "yearly", ENV).amount, 6990);
  assert.equal(resolveCheckoutPlan("enterprise", "yearly", ENV).openpayPlanId, "plan_enterprise_y");
  for (const key of Object.keys(PLAN_CATALOG)) {
    assert.equal(PLAN_CATALOG[key].yearly_amount, PLAN_CATALOG[key].subscription_amount * 10, key);
  }
});

test("nombres visibles: sin importar mayusculas, acentos ni espacios", () => {
  for (const name of ["Básico", "Basico", "BÁSICO", "  basico  "]) {
    assert.equal(resolveCheckoutPlan(name, "monthly", ENV).key, "basico", name);
  }
  assert.equal(resolveCheckoutPlan("PREMIUM", "monthly", ENV).key, "premium");
  assert.equal(resolveCheckoutPlan("Enterprise", "yearly", ENV).key, "enterprise");
});

test("planes pausados, hardware, desconocidos o vacios: 400", () => {
  for (const name of ["All-Inclusive", "all inclusive", "Starter", "Dúo", "Duo", "Pro-Caja", "Carrito", "cart", "Hardware", "monthly", "yearly", "Premium Plus", "", "   ", null, undefined, "toString", "__proto__"]) {
    rejectsWith(400, () => resolveCheckoutPlan(name, "monthly", ENV), String(name));
  }
});

test("planType distinto de monthly o yearly: 400", () => {
  for (const planType of ["", "annual", "anual", "Monthly", "weekly", null, undefined]) {
    rejectsWith(400, () => resolveCheckoutPlan("premium", planType, ENV), String(planType));
  }
});

test("falta el id de Openpay del ciclo elegido: 503 (nunca usa el plan TEST)", () => {
  rejectsWith(503, () => resolveCheckoutPlan("basico", "monthly", { OPENPAY_PLAN_ID_BASICO_TEST: "plan_test" }), "solo TEST");
  rejectsWith(503, () => resolveCheckoutPlan("premium", "yearly", { ...ENV, OPENPAY_PLAN_ID_PREMIUM_ANUAL: "" }), "vacio");
  rejectsWith(503, () => resolveCheckoutPlan("enterprise", "monthly", { ...ENV, OPENPAY_PLAN_ID_ENTERPRISE: "   " }), "espacios");
  rejectsWith(503, () => resolveCheckoutPlan("basico", "monthly", {}), "sin env");
});
