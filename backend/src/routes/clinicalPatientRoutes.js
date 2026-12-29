const express = require("express");
const controller = require("../controllers/clinicalPatientController");
const { requireClinicalAccess, requireClinicalAccessOr } = require("../middleware/authMiddleware");

const router = express.Router();

// Caja busca y registra pacientes; el expediente sigue siendo solo clinico.
router.get("/", requireClinicalAccessOr(["cajero"]), controller.listValidation, controller.listPatients);
router.post("/", requireClinicalAccessOr(["cajero"]), controller.createValidation, controller.createPatient);
router.get("/:id", requireClinicalAccess, controller.idValidation, controller.getPatientDetail);
router.put("/:id", requireClinicalAccess, controller.updateValidation, controller.updatePatient);
router.patch("/:id/status", requireClinicalAccess, controller.statusValidation, controller.updatePatientStatus);

module.exports = router;
