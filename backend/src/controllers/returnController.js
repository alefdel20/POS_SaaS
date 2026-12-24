const { body, param } = require("express-validator");
const asyncHandler = require("../utils/asyncHandler");
const validateRequest = require("../middleware/validateRequest");
const returnService = require("../services/returnService");

const saleIdValidation = [param("id").isInt({ min: 1 }), validateRequest];

const returnIdValidation = [param("returnId").isInt({ min: 1 }), validateRequest];

const createReturnValidation = [
  param("id").isInt({ min: 1 }),
  body("return_reason").trim().notEmpty(),
  body("resolution_type").isIn(["refund_cash", "credit_note", "exchange"]),
  body("notes").optional({ values: "falsy" }).trim(),
  body("items").isArray({ min: 1 }),
  body("items.*.sale_item_id").isInt({ min: 1 }),
  body("items.*.quantity_returned").isFloat({ gt: 0 }),
  // product_id/unit_price/subtotal_returned are still sent by the UI but ignored: taken from the sale.
  body("items.*.product_id").optional({ nullable: true }),
  body("items.*.unit_price").optional({ nullable: true }),
  body("items.*.subtotal_returned").optional({ nullable: true }),
  body("items.*.restock").optional().isBoolean(),
  body("exchange_items").optional().isArray(),
  body("exchange_items.*.product_id").isInt({ min: 1 }),
  body("exchange_items.*.quantity").isFloat({ min: 0.001 }),
  // unit_price/subtotal are still sent by the UI but ignored: the price comes from the product.
  body("exchange_items.*.unit_price").optional().isFloat({ min: 0 }),
  body("exchange_items.*.subtotal").optional().isFloat({ min: 0 }),
  // Checked against the server's own amount, never stored.
  body("exchange_difference").optional({ nullable: true }).isFloat(),
  body("exchange_difference_payment_method").optional({ nullable: true }).isIn(["cash", "card", "transfer"]),
  validateRequest
];

const createReturn = asyncHandler(async (req, res) => {
  const result = await returnService.createReturn(
    Number(req.params.id),
    req.body,
    req.user
  );
  res.status(201).json(result);
});

const approveReturn = asyncHandler(async (req, res) => {
  res.json(await returnService.approveReturn(Number(req.params.returnId), req.user));
});

const rejectReturn = asyncHandler(async (req, res) => {
  res.json(await returnService.rejectReturn(Number(req.params.returnId), req.user));
});

const getReturnsBySale = asyncHandler(async (req, res) => {
  res.json(await returnService.getReturnsBySale(Number(req.params.id), req.user));
});

module.exports = {
  saleIdValidation,
  returnIdValidation,
  createReturnValidation,
  createReturn,
  approveReturn,
  rejectReturn,
  getReturnsBySale
};
