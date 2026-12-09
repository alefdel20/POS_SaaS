const express = require("express");
const { requireRole } = require("../middleware/authMiddleware");
const controller = require("../controllers/subscriptionController");

const router = express.Router();

// Tenant self-service cancellation — only the business admin can cancel their own subscription.
router.post(
  "/cancel",
  requireRole(["admin"]),
  controller.cancelValidation,
  controller.cancelSubscription
);

router.put(
  "/report-hour",
  requireRole(["admin", "superusuario"]),
  controller.reportHourValidation,
  controller.updateReportHour
);

router.put(
  "/alert-hours",
  requireRole(["admin", "superusuario"]),
  controller.alertHoursValidation,
  controller.updateAlertHours
);

// Changes plan_name/amount without charging: superusuario only (admins pay through /upgrade).
router.patch("/plan", requireRole(["superusuario", "superadmin"]), controller.changePlan);

router.post("/upgrade", requireRole(["superadmin", "admin"]), controller.upgradePlan);

module.exports = router;
