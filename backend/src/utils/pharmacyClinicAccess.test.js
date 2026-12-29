// Paso caja <-> doctor: quien entra a cada ruta segun rol y giro.
// Run with: node --test src/utils/pharmacyClinicAccess.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");

const saleRoutes = require("../routes/saleRoutes");
const { requireClinicalAccessOr, requireClinicalPos } = require("../middleware/authMiddleware");

function allows(middleware, user) {
  let result;
  middleware({ user }, {}, (error) => { result = !error; });
  return result;
}

test("caja entra a las rutas de consultorio solo en giros con consultorio", () => {
  const gate = requireClinicalAccessOr(["cajero"]);
  assert.equal(allows(gate, { role: "cajero", pos_type: "FarmaciaConsultorio" }), true);
  assert.equal(allows(gate, { role: "cajero", pos_type: "Farmacia" }), false);
  assert.equal(allows(gate, { role: "gerente", pos_type: "FarmaciaConsultorio" }), false);
  assert.equal(allows(gate, { role: "clinico", pos_type: "FarmaciaConsultorio" }), true);
  assert.equal(allows(gate, undefined), false);
});

test("la cola de cobro existe en todos los giros con consultorio y en ningun otro", () => {
  for (const posType of ["Veterinaria", "Dentista", "FarmaciaConsultorio", "ClinicaChica"]) {
    assert.equal(allows(requireClinicalPos, { role: "clinico", pos_type: posType }), true, posType);
  }
  assert.equal(allows(requireClinicalPos, { role: "cajero", pos_type: "Farmacia" }), false);
});

test("el doctor cobra solo con cobro directo activado", () => {
  const gate = saleRoutes.stack.find((layer) => layer.route?.path === "/" && layer.route.methods.post).route.stack[0].handle;
  assert.equal(allows(gate, { role: "clinico", cobro_directo: true }), true);
  assert.equal(allows(gate, { role: "clinico", cobro_directo: false }), false);
  assert.equal(allows(gate, { role: "cajero" }), true);
});
