const express = require("express");
const requireInternalToken = require("../middleware/internalAuth");
const { buildPublicLimiter } = require("../middleware/rateLimiters");
const asyncHandler = require("../utils/asyncHandler");
const { listProvisioningIssues } = require("../services/provisioningIssuesService");
const { retryProvisioning } = require("../services/provisioningRetryService");

const router = express.Router();

// ankode-agent only (service-to-service, bearer ANKODE_INTERNAL_TOKEN), mounted
// at /internal with auth: false in app.js, same pattern as internalReminderRoutes.
router.use(requireInternalToken);

const issuesLimiter = buildPublicLimiter({ windowMs: 60 * 1000, max: 30 });

// Read-only: onboardings that may be paid but not provisioned. No personal data.
router.get("/provisioning/issues", issuesLimiter, asyncHandler(async (req, res) => {
  res.json(await listProvisioningIssues(req.query));
}));

const retryLimiter = buildPublicLimiter({ windowMs: 60 * 1000, max: 10 });

// Manual/internal retry of a paid onboarding. Never creates Openpay objects.
router.post("/provisioning/:orderId/retry", retryLimiter, express.json(), asyncHandler(async (req, res) => {
  const { status, body } = await retryProvisioning(req.params.orderId, req.body || {});
  res.status(status).json(body);
}));

module.exports = router;
