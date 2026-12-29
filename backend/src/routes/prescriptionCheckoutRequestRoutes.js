const express = require("express");
const controller = require("../controllers/prescriptionCheckoutRequestController");
const { requireRole, requireClinicalPos } = require("../middleware/authMiddleware");

const router = express.Router();

// Recetas pendientes de cobro: solo giros con consultorio. El sidebar ya lo oculta
// (navigation.ts), este gate cierra el endpoint para los demas.

router.get("/", requireRole(["superusuario", "superadmin", "admin", "gerente", "cajero"]), requireClinicalPos, controller.listValidation, controller.listPrescriptionCheckoutRequests);
// Nota deliberada: a diferencia de product-update-requests (que excluye cajero
// del summary), aqui SI se incluye cajero porque es quien necesita ver el
// conteo de pendientes en su propia cola de trabajo (caja).
router.get("/pending-summary", requireRole(["superusuario", "superadmin", "admin", "gerente", "cajero"]), requireClinicalPos, controller.getPendingSummary);
// Debe ir DESPUES de "/pending-summary" — Express matchea rutas en orden y
// "/:id" antes capturaria "pending-summary" como si fuera un id.
router.get("/:id", requireRole(["superusuario", "superadmin", "admin", "gerente", "cajero"]), requireClinicalPos, controller.getByIdValidation, controller.getPrescriptionCheckoutRequestById);
// Mismo set que requireClinicalAccess (authMiddleware.js) / ROUTE_ROLES.clinical
// (frontend/src/utils/roles.ts) — quien puede operar el modulo clinico en
// general, no solo "clinico". MedicalConsultationsPage.tsx (origen del boton
// "Pasar a cobro") ya es accesible a superusuario/admin/clinico.
router.post("/", requireRole(["superusuario", "admin", "clinico"]), requireClinicalPos, controller.createValidation, controller.createPrescriptionCheckoutRequest);
router.post("/:id/complete", requireRole(["superusuario", "superadmin", "admin", "gerente", "cajero"]), requireClinicalPos, controller.completeValidation, controller.completePrescriptionCheckoutRequest);
router.post("/:id/cancel", requireRole(["clinico", "superusuario", "superadmin", "admin", "gerente"]), requireClinicalPos, controller.cancelValidation, controller.cancelPrescriptionCheckoutRequest);

module.exports = router;
