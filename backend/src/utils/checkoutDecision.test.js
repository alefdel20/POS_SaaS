// decideCheckout (openPayController.js): pure decision for POST /openpay/checkout,
// before any DB row, Openpay customer or charge. Env injected. No network, no database.
// Run with: node --test src/utils/checkoutDecision.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");

const { decideCheckout } = require("../controllers/openPayController");

const ENV = {
  OPENPAY_PLAN_ID_BASICO: "plan_basico_m",
  OPENPAY_PLAN_ID_PREMIUM: "plan_premium_m",
  OPENPAY_PLAN_ID_ENTERPRISE: "plan_enterprise_m",
  OPENPAY_PLAN_ID_BASICO_ANUAL: "plan_basico_y",
  OPENPAY_PLAN_ID_PREMIUM_ANUAL: "plan_premium_y",
  OPENPAY_PLAN_ID_ENTERPRISE_ANUAL: "plan_enterprise_y"
};

// What the live landing sends today (CheckoutModal.jsx).
function landingBody(overrides = {}) {
  return {
    planType: "monthly",
    amount: 349,
    cardToken: "tok_x",
    email: "dueno@negocio.mx",
    name: "Dueño",
    businessName: "Abarrotes Sol",
    ownerName: "Dueño",
    password: "secreta123",
    posType: "Tienda",
    planName: "Básico",
    isCartCheckout: false,
    paymentMethod: "card",
    deviceSessionId: "dev_1",
    ...overrides
  };
}

function rejects(statusCode, body, env = ENV) {
  assert.throws(() => decideCheckout(body, env), (error) => error.statusCode === statusCode && /[a-záéíóúñ]/i.test(error.message));
}

test("alta con el cuerpo actual de la landing: plan y monto salen del catalogo", () => {
  const monthly = decideCheckout(landingBody(), ENV);
  assert.equal(monthly.kind, "signup");
  assert.deepEqual(monthly.plan, { key: "basico", plan_name: "Básico", amount: 349, openpayPlanId: "plan_basico_m" });

  const yearly = decideCheckout(landingBody({ planType: "yearly", planName: "Premium", amount: 6990 }), ENV);
  assert.deepEqual(yearly.plan, { key: "premium", plan_name: "Premium", amount: 6990, openpayPlanId: "plan_premium_y" });
});

test("el monto del cliente no cambia el plan ni el monto", () => {
  assert.equal(decideCheckout(landingBody({ amount: 10 }), ENV).plan.amount, 349);
  assert.equal(decideCheckout(landingBody({ amount: "abc" }), ENV).plan.amount, 349);
});

test("todos los giros de la landing son validos", () => {
  for (const posType of ["Tienda", "Papelería", "Tlapalería", "Restaurante", "Veterinaria"]) {
    assert.equal(decideCheckout(landingBody({ posType }), ENV).kind, "signup", posType);
  }
});

test("SPEI y hardware: 400 antes de resolver el plan", () => {
  rejects(400, landingBody({ paymentMethod: "spei", cardToken: null }));
  rejects(400, landingBody({ planName: "Carrito" }));
  rejects(400, landingBody({ posType: "cart" }));
  rejects(400, landingBody({ isCartCheckout: true }));
  // SPEI is rejected even when the plan id is not configured (no 503 leak).
  rejects(400, landingBody({ paymentMethod: "spei" }), {});
});

test("plan desconocido o pausado: 400; id de Openpay sin configurar: 503", () => {
  for (const planName of ["All-Inclusive", "Starter", "Pro-Caja", "", undefined]) {
    rejects(400, landingBody({ planName }));
  }
  rejects(503, landingBody(), {});
  rejects(503, landingBody({ planType: "yearly" }), { OPENPAY_PLAN_ID_BASICO: "plan_basico_m" });
});

test("giro faltante o no reconocido: 400 'Selecciona el giro de tu negocio'", () => {
  for (const posType of [undefined, "", "basico", "premium", "Ferreteria Industrial X"]) {
    assert.throws(() => decideCheckout(landingBody({ posType }), ENV), (error) => error.statusCode === 400 && error.message === "Selecciona el giro de tu negocio", String(posType));
  }
});

test("alta incompleta: 400 (antes caia en Path B y cobraba sin crear cuenta)", () => {
  rejects(400, landingBody({ businessName: "" }));
  rejects(400, landingBody({ ownerName: "" }));
  rejects(400, landingBody({ password: "" }));
});

test("businessId sin password: renovacion (la autenticacion la exige el handler)", () => {
  const decision = decideCheckout(landingBody({ businessId: "12", password: "" }), ENV);
  assert.equal(decision.kind, "renewal");
  assert.equal(decision.businessId, 12);
  assert.equal(decision.plan.openpayPlanId, "plan_basico_m");
  // businessId with a password is still a signup, as before.
  assert.equal(decideCheckout(landingBody({ businessId: 12 }), ENV).kind, "signup");
});
