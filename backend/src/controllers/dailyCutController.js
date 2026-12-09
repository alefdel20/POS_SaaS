const { body, query } = require("express-validator");
const asyncHandler = require("../utils/asyncHandler");
const validateRequest = require("../middleware/validateRequest");
const dailyCutService = require("../services/dailyCutService");

const listValidation = [
  query("date").optional().isISO8601(),
  query("date_from").optional().isISO8601(),
  query("date_to").optional().isISO8601(),
  query("user_id").optional().isInt(),
  query("month").optional().matches(/^\d{4}-\d{2}$/),
  validateRequest
];

const exportValidation = [
  query("period").optional().isIn(["daily", "monthly"]),
  query("date").optional().isISO8601(),
  query("date_from").optional().isISO8601(),
  query("date_to").optional().isISO8601(),
  query("user_id").optional().isInt(),
  query("month").optional().matches(/^\d{4}-\d{2}$/),
  validateRequest
];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const cashRegisterHistoryValidation = [
  query("limit").optional().isInt({ min: 1 }),
  query("offset").optional().isInt({ min: 0 }),
  query("from").optional().matches(DATE_ONLY).bail().isISO8601({ strict: true }),
  query("to").optional().matches(DATE_ONLY).bail().isISO8601({ strict: true }),
  validateRequest
];

const manualCutValidation = [
  body("cut_date").optional({ values: "falsy" }).isISO8601(),
  body("notes").optional({ values: "falsy" }).trim(),
  body("cash_count").optional({ values: "falsy" }).isObject(),
  body("cash_counted_total").optional({ values: "falsy" }).isNumeric(),
  body("cash_difference").optional({ values: "falsy" }).isNumeric(),
  validateRequest
];

const listDailyCuts = asyncHandler(async (req, res) => {
  res.json(await dailyCutService.listDailyCuts(req.query, req.user));
});

const getTodayDailyCut = asyncHandler(async (req, res) => {
  res.json(await dailyCutService.getTodayDailyCut(req.user));
});

const hourlyValidation = [
  query("date").optional().isISO8601(),
  validateRequest
];

const getHourlySales = asyncHandler(async (req, res) => {
  res.json(await dailyCutService.getHourlySales(req.query.date, req.user));
});

const exportDailyCuts = asyncHandler(async (req, res) => {
  const { buffer, filename } = await dailyCutService.exportDailyCutsExcel(req.query.period || "daily", req.query, req.user);

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(Buffer.from(buffer));
});

const listManualCuts = asyncHandler(async (req, res) => {
  res.json(await dailyCutService.listManualCuts(req.query, req.user));
});

const createManualCut = asyncHandler(async (req, res) => {
  res.status(201).json(await dailyCutService.createManualCut(req.body, req.user));
});

const openCashRegisterValidation = [
  body("opening_amount").isFloat({ min: 0 }).withMessage("opening_amount debe ser >= 0"),
  body("branch_id").optional({ values: "falsy" }).isInt({ min: 1 }),
  body("notes").optional({ values: "falsy" }).trim(),
  body("close_previous").optional({ values: "null" }).isBoolean({ strict: true }).withMessage("close_previous debe ser booleano"),
  validateRequest
];

const openCashRegister = asyncHandler(async (req, res) => {
  const result = await dailyCutService.openCashRegister(req.body, req.user);
  res.status(201).json(result);
});

// closing_amount / notes are validated in the service (parseCloseCashRegisterPayload).
const closeCashRegister = asyncHandler(async (req, res) => {
  res.json(await dailyCutService.closeCashRegister(req.body, req.user));
});

const listCashRegisterSessions = asyncHandler(async (req, res) => {
  res.json(await dailyCutService.listCashRegisterSessions(req.query, req.user));
});

const getCurrentSession = asyncHandler(async (req, res) => {
  const result = await dailyCutService.getCurrentSession(req.user);
  res.json(result);
});

module.exports = {
  listValidation,
  exportValidation,
  manualCutValidation,
  hourlyValidation,
  listDailyCuts,
  getTodayDailyCut,
  getHourlySales,
  exportDailyCuts,
  listManualCuts,
  createManualCut,
  openCashRegisterValidation,
  openCashRegister,
  closeCashRegister,
  cashRegisterHistoryValidation,
  listCashRegisterSessions,
  getCurrentSession
};
