const express = require("express");
const controller = require("../controllers/clinicalAppointmentController");
const { requireClinicalAccess, requireClinicalAccessOr } = require("../middleware/authMiddleware");

const router = express.Router();

// Caja pasa pacientes con el doctor (ver agenda y crear citas); editar es solo clinico.
router.get("/", requireClinicalAccessOr(["cajero"]), controller.listValidation, controller.listAppointments);
router.get("/doctors", requireClinicalAccessOr(["cajero"]), controller.listDoctors);
router.post("/", requireClinicalAccessOr(["cajero"]), controller.createValidation, controller.createAppointment);
router.get("/:id", requireClinicalAccessOr(["cajero"]), controller.idValidation, controller.getAppointmentDetail);
router.put("/:id", requireClinicalAccess, controller.updateValidation, controller.updateAppointment);

module.exports = router;
