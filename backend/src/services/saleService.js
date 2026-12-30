const { createHash } = require("crypto");
const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const { recomputeDailyCut } = require("./dailyCutService");
const { ensureAutomaticReminders, ensureLowStockRemindersForProductIds } = require("./reminderService");
const { requireActorBusinessId } = require("../utils/tenant");
const { canApplyDiscount } = require("../utils/roles");
const { getMexicoCityDate, getMexicoCityTime } = require("../utils/timezone");
const { createAdministrativeInvoiceFromSale } = require("./adminInvoiceService");
const { saveAuditLog } = require("./auditLogService");
const { emitActorAutomationEvent } = require("./automationEventService");
const { canUseCreditCollections, controlsStock, usesHumanPatientsOnly } = require("../utils/business");
const { PENDING_QUANTITY_SQL } = require("../utils/prescriptionPending");
const { findOrCreateClient } = require("./clientService");
const { calculateKitPrice } = require("./kitService");
const { lockCheckoutForSale, completeCheckoutForSale, reopenCheckoutForCancelledSale } = require("./prescriptionCheckoutRequestService");
// Fase 5, Parte B: dispensacion. syncPrescriptionToHealthcareOnUpdate is
// reused here (not a new function) purely as an auto-heal — see
// recordHealthcareDispensingLog below — for the rare case a prescription's
// healthcare.prescriptions/prescription_items mirror doesn't exist yet
// (e.g. a prescription created before Fase 5 Parte A shipped and never
// edited since). resolveHealthcareSubject resolves the dispensing_logs
// subject_type/patient_id/pet_id, same translation every other healthcare.*
// write already goes through.
const { syncPrescriptionToHealthcareOnUpdate, resolveHealthcareSubject } = require("../utils/healthcareSubjectTranslation");
const { INTEGER_UNITS, isIntegerUnit, isFractionalUnit } = require("../constants/saleUnits");

const INTEGER_UNITS_SQL_LIST = [...INTEGER_UNITS].map((unit) => `'${unit}'`).join(", ");

function roundToScale(value, scale) {
  const numericValue = Number(value || 0);
  if (!Number.isFinite(numericValue)) {
    throw new ApiError(400, "Invalid numeric value");
  }
  const factor = 10 ** scale;
  return Math.round((numericValue + Number.EPSILON) * factor) / factor;
}

function roundQuantity(value) {
  return roundToScale(value, 3);
}

function roundMoney(value) {
  return roundToScale(value, 2);
}

function normalizeBalanceDue(value) {
  const rounded = roundMoney(value);
  return Math.abs(rounded) < 0.005 ? 0 : rounded;
}

function normalizeMoneyValue(value, fieldLabel, options = {}) {
  const allowNull = Boolean(options.allowNull);
  if (value === undefined || value === null || value === "") {
    if (allowNull) {
      return null;
    }
    return 0;
  }

  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue < 0) {
    throw new ApiError(400, `${fieldLabel} must be a valid positive number`);
  }
  // 1e-3: 128.2 * 100000 deja residuo de punto flotante; un sexto decimal real deja al menos 0.1.
  if (Math.abs(numericValue * 100000 - Math.round(numericValue * 100000)) > 1e-3) {
    throw new ApiError(400, `${fieldLabel} cannot exceed 5 decimals`);
  }
  return roundToScale(numericValue, 5);
}

function multiplyMoney(left, right) {
  return roundToScale(Number(left || 0) * Number(right || 0), 5);
}

function buildSaleAuditMetadata(actor, extra = {}) {
  if (!actor?.support_context) {
    return extra;
  }
  return {
    ...extra,
    is_support_mode: true,
    support_session_id: actor.support_context.session_id,
    support_actor_user_id: actor.support_context.actor_user_id,
    support_target_business_id: actor.support_context.business_id,
    support_reason: actor.support_context.reason
  };
}

function computeDiscountedPrice(product) {
  if (product.status !== "activo" || !product.discount_type || product.discount_value === null || !product.discount_start) return null;
  const now = new Date();
  const start = new Date(product.discount_start);
  if (Number.isNaN(start.getTime()) || now < start) return null;
  if (product.discount_end) {
    const end = new Date(product.discount_end);
    if (Number.isNaN(end.getTime()) || now > end) return null;
  }
  if (product.discount_type === "percentage") return roundToScale(Math.max(Number(product.price) - Number(product.price) * (Number(product.discount_value) / 100), 0), 5);
  if (product.discount_type === "fixed") return roundToScale(Math.max(Number(product.price) - Number(product.discount_value), 0), 5);
  return null;
}

function isOlderThan21Days(createdAt) {
  if (!createdAt) return false;
  return new Date(createdAt) <= new Date(Date.now() - 21 * 24 * 60 * 60 * 1000);
}

function normalizeNumber(value) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseTransferNotes(notes) {
  try { return notes ? JSON.parse(notes) : {}; } catch { return {}; }
}

function mapSaleRow(row) {
  if (!row) return null;
  const { idempotency_key: _key, idempotency_hash: _hash, ...sale } = row;
  return {
    ...sale,
    status: row.status || "completed",
    cancellation_reason: row.cancellation_reason || null,
    cancelled_by: row.cancelled_by || null,
    cancelled_at: row.cancelled_at || null,
    transfer_snapshot: row.transfer_snapshot || parseTransferNotes(row.notes),
    invoice_data: row.invoice_data || {},
    stamp_snapshot: row.stamp_snapshot || {},
    requires_administrative_invoice: Boolean(row.requires_administrative_invoice),
    items_summary: row.items_summary || ""
  };
}

function buildValidSaleStatusClause(alias = "sales") {
  return `COALESCE(${alias}.status, 'completed') <> 'cancelled'`;
}

function normalizeSaleUnit(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized || "pieza";
}

// Puramente informativo (nunca entra en subtotal, stock ni CFDI) — ver
// item.quantity/unitPrice/subtotal para los valores que sí gobiernan el
// negocio. Si solo uno de los dos llega en el payload, ambos se descartan:
// un "20" sin unidad (o una unidad sin cantidad) no sirve para mostrarse.
function normalizeDisplayQuantity(rawDisplayUnit, rawDisplayQuantity) {
  const displayUnit = String(rawDisplayUnit ?? "").trim();
  const displayQuantityValue = rawDisplayQuantity === undefined || rawDisplayQuantity === null || rawDisplayQuantity === ""
    ? null
    : Number(rawDisplayQuantity);
  const hasValidQuantity = displayQuantityValue !== null && Number.isFinite(displayQuantityValue);

  if (!displayUnit || !hasValidQuantity) {
    return { displayUnit: null, displayQuantity: null };
  }

  return { displayUnit, displayQuantity: displayQuantityValue };
}

// Same SKU as initialCatalogSeedService.VETERINARY_CONSULTATION_SKU (charged from PrescriptionCheckoutPage).
const VARIABLE_PRICE_SERVICE_SKU = "SERV-CONSULTA";

function hasMoreThanThreeDecimals(value) {
  return Math.abs(Number(value) * 1000 - Math.round(Number(value) * 1000)) > 1e-3;
}

function formatQuantity(quantity, unit) {
  const numericValue = Number(quantity || 0);
  if (isIntegerUnit(unit)) {
    return String(Math.trunc(numericValue));
  }
  return String(roundQuantity(numericValue));
}

function buildItemsSummary(items = []) {
  return items
    .map((item) => `${formatQuantity(item.quantity, item.unidad_de_venta || "pieza")} ${item.unidad_de_venta || "pieza"} ${item.product_name}`)
    .join(", ");
}

function validateSaleQuantity(quantity, unit) {
  const numericValue = Number(quantity);
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    throw new ApiError(400, "Quantity must be greater than zero");
  }
  if (isIntegerUnit(unit) && !Number.isInteger(numericValue)) {
    throw new ApiError(400, `Quantity must be an integer for ${unit}`);
  }
  if (isFractionalUnit(unit) && hasMoreThanThreeDecimals(numericValue)) {
    throw new ApiError(400, `Quantity cannot exceed 3 decimals for ${unit}`);
  }
  return roundQuantity(numericValue);
}

function appendBusinessScope(filters, actor, alias = "sales") {
  filters.values.push(requireActorBusinessId(actor));
  filters.conditions.push(`${alias}.business_id = $${filters.values.length}`);
}

function buildSaleFilters(filters = {}, actor) {
  const state = { conditions: [], values: [] };
  appendBusinessScope(state, actor);
  const add = (sql, value) => { state.values.push(value); state.conditions.push(sql.replace("?", `$${state.values.length}`)); };
  if (filters.date) add("sales.sale_date = ?::date", filters.date);
  if (filters.date_from) add("sales.sale_date >= ?::date", filters.date_from);
  if (filters.date_to) add("sales.sale_date <= ?::date", filters.date_to);
  if (filters.user_id) add("sales.user_id = ?", Number(filters.user_id));
  if (filters.cashier) add("users.full_name ILIKE ?", `%${String(filters.cashier).trim()}%`);
  if (filters.payment_method) add("sales.payment_method = ?", filters.payment_method);
  if (filters.folio) add("CAST(sales.id AS TEXT) ILIKE ?", `%${String(filters.folio).trim()}%`);
  const totalMin = normalizeNumber(filters.total_min);
  if (totalMin !== null) add("sales.total >= ?", totalMin);
  const totalMax = normalizeNumber(filters.total_max);
  if (totalMax !== null) add("sales.total <= ?", totalMax);
  if (filters.total !== undefined && filters.total !== null && filters.total !== "") add("sales.total = ?", Number(filters.total));
  return { whereClause: state.conditions.length ? `WHERE ${state.conditions.join(" AND ")}` : "", values: state.values };
}

async function getActiveCompanyProfile(actor, client = pool) {
  const businessId = requireActorBusinessId(actor);
  const { rows } = await client.query(
    `SELECT *
     FROM company_profiles
     WHERE profile_key = 'default' AND is_active = TRUE AND business_id = $1
     LIMIT 1`,
    [businessId]
  );
  return rows[0] || null;
}

function hasCompleteFiscalProfile(profile) {
  return Boolean(profile && profile.fiscal_rfc && profile.fiscal_business_name && profile.fiscal_regime && profile.fiscal_address);
}

async function listSales(filters = {}, actor) {
  const { whereClause, values } = buildSaleFilters(filters, actor);
  const { rows } = await pool.query(
    `SELECT sales.*, users.full_name AS cashier_name,
            COALESCE(items_summary.summary, '') AS items_summary
     FROM sales
     INNER JOIN users ON users.id = sales.user_id AND users.business_id = sales.business_id
     LEFT JOIN LATERAL (
       SELECT STRING_AGG(
         CONCAT(
           CASE
             WHEN COALESCE(si.unidad_de_venta, p.unidad_de_venta, 'pieza') IN (${INTEGER_UNITS_SQL_LIST})
               THEN TRUNC(si.quantity)::text
             ELSE TO_CHAR(si.quantity, 'FM999999990.000')
           END,
           ' ',
           COALESCE(si.unidad_de_venta, p.unidad_de_venta, 'pieza'),
           ' ',
           COALESCE(p.name, pk.name, 'Producto eliminado')
         ),
         ', '
         ORDER BY si.id
       ) AS summary
       FROM sale_items si
       LEFT JOIN products p ON p.id = si.product_id AND p.business_id = si.business_id
       LEFT JOIN product_kits pk ON pk.id = si.kit_id AND pk.business_id = si.business_id
       WHERE si.sale_id = sales.id AND si.business_id = sales.business_id
     ) items_summary ON TRUE
     ${whereClause}
     ORDER BY sales.created_at DESC`,
    values
  );
  return rows.map(mapSaleRow);
}

async function listRecentSales(actor) {
  const businessId = requireActorBusinessId(actor);
  const { rows } = await pool.query(
    `SELECT sales.*, users.full_name AS cashier_name,
            COALESCE(items_summary.summary, '') AS items_summary
     FROM sales
     INNER JOIN users ON users.id = sales.user_id AND users.business_id = sales.business_id
     LEFT JOIN LATERAL (
       SELECT STRING_AGG(
         CONCAT(
           CASE
             WHEN COALESCE(si.unidad_de_venta, p.unidad_de_venta, 'pieza') IN (${INTEGER_UNITS_SQL_LIST})
               THEN TRUNC(si.quantity)::text
             ELSE TO_CHAR(si.quantity, 'FM999999990.000')
           END,
           ' ',
           COALESCE(si.unidad_de_venta, p.unidad_de_venta, 'pieza'),
           ' ',
           COALESCE(p.name, pk.name, 'Producto eliminado')
         ),
         ', '
         ORDER BY si.id
       ) AS summary
       FROM sale_items si
       LEFT JOIN products p ON p.id = si.product_id AND p.business_id = si.business_id
       LEFT JOIN product_kits pk ON pk.id = si.kit_id AND pk.business_id = si.business_id
       WHERE si.sale_id = sales.id AND si.business_id = sales.business_id
     ) items_summary ON TRUE
     WHERE sales.business_id = $1
       AND ${buildValidSaleStatusClause("sales")}
     ORDER BY sales.created_at DESC
     LIMIT 10`,
    [businessId]
  );
  return rows.map(mapSaleRow);
}

async function getSaleDetail(saleId, actor) {
  const businessId = requireActorBusinessId(actor);
  const { rows } = await pool.query(
    `SELECT sales.*, users.full_name AS cashier_name, users.username AS cashier_username
     FROM sales
     INNER JOIN users ON users.id = sales.user_id AND users.business_id = sales.business_id
     WHERE sales.id = $1 AND sales.business_id = $2`,
    [saleId, businessId]
  );
  const sale = mapSaleRow(rows[0]);
  if (!sale) throw new ApiError(404, "Sale not found");

  const { rows: itemRows } = await pool.query(
    `SELECT sale_items.id, sale_items.product_id, COALESCE(NULLIF(sale_items.product_name_snapshot, ''), products.name, product_kits.name) AS product_name, products.sku, sale_items.quantity, sale_items.unit_price, sale_items.subtotal,
            COALESCE(sale_items.unidad_de_venta, products.unidad_de_venta, 'pieza') AS unidad_de_venta,
            sale_items.display_unit, sale_items.display_quantity
     FROM sale_items
     LEFT JOIN products ON products.id = sale_items.product_id AND products.business_id = sale_items.business_id
     LEFT JOIN product_kits ON product_kits.id = sale_items.kit_id AND product_kits.business_id = sale_items.business_id
     WHERE sale_items.sale_id = $1 AND sale_items.business_id = $2
     ORDER BY sale_items.id ASC`,
    [saleId, sale.business_id]
  );
  const { rows: paymentRows } = await pool.query(
    `SELECT id, payment_date, amount, payment_method, notes, created_at
     FROM credit_payments
     WHERE sale_id = $1 AND business_id = $2
     ORDER BY payment_date ASC, id ASC`,
    [saleId, sale.business_id]
  );
  // Restaurant split payments (empty for every other sale).
  const { rows: splitPaymentRows } = await pool.query(
    `SELECT id, payment_method, amount, tip_amount, created_at
     FROM restaurant_payments
     WHERE sale_id = $1 AND business_id = $2
     ORDER BY id ASC`,
    [saleId, sale.business_id]
  );

  return {
    ...sale,
    folio: sale.id,
    user: { id: sale.user_id, full_name: sale.cashier_name, username: sale.cashier_username },
    credit_info: sale.payment_method === "credit" ? {
      customer_name: sale.customer_name,
      customer_phone: sale.customer_phone,
      initial_payment: Number(sale.initial_payment || 0),
      balance_due: Number(sale.balance_due || 0),
      payments: paymentRows.map((payment) => ({ ...payment, amount: Number(payment.amount) }))
    } : null,
    transfer_info: sale.payment_method === "transfer" ? sale.transfer_snapshot : null,
    payments: splitPaymentRows.map((payment) => ({ ...payment, amount: Number(payment.amount), tip_amount: Number(payment.tip_amount) })),
    invoice_info: sale.sale_type === "invoice" ? {
      status: sale.invoice_status,
      stamp_status: sale.stamp_status,
      stamp_snapshot: sale.stamp_snapshot,
      invoice_data: sale.invoice_data
    } : null,
    items_summary: buildItemsSummary(itemRows),
    items: itemRows.map((item) => ({
      ...item,
      unidad_de_venta: item.unidad_de_venta || "pieza",
      quantity: Number(item.quantity),
      unit_price: Number(item.unit_price),
      subtotal: Number(item.subtotal)
    }))
  };
}

async function getSalesTrends(period, actor) {
  const periods = { week: { label: "week", trunc: "week", interval: "12 weeks" }, month: { label: "month", trunc: "month", interval: "12 months" }, year: { label: "year", trunc: "year", interval: "5 years" } };
  const selected = periods[period];
  if (!selected) throw new ApiError(400, "Invalid trend period");
  const params = [requireActorBusinessId(actor)];
  const { rows } = await pool.query(
    `WITH aggregated AS (
       SELECT DATE_TRUNC('${selected.trunc}', sales.sale_date::timestamp)::date AS period_start,
              sale_items.product_id,
              products.name AS product_name,
              products.sku,
              SUM(sale_items.quantity) AS units_sold,
              SUM(sale_items.subtotal) AS revenue
       FROM sale_items
       INNER JOIN sales ON sales.id = sale_items.sale_id AND sales.business_id = sale_items.business_id
       INNER JOIN products ON products.id = sale_items.product_id AND products.business_id = sale_items.business_id
       WHERE sales.sale_date >= CURRENT_DATE - INTERVAL '${selected.interval}'
         AND sales.business_id = $1
         AND ${buildValidSaleStatusClause("sales")}
       GROUP BY DATE_TRUNC('${selected.trunc}', sales.sale_date::timestamp)::date, sale_items.product_id, products.name, products.sku
     ),
     ranked AS (
       SELECT aggregated.*, ROW_NUMBER() OVER (PARTITION BY aggregated.period_start ORDER BY aggregated.units_sold DESC, aggregated.revenue DESC, aggregated.product_id ASC) AS position
       FROM aggregated
     )
     SELECT * FROM ranked WHERE position <= 10 ORDER BY period_start DESC, position ASC`,
    params
  );
  return { period: selected.label, items: rows.map((row) => ({ ...row, position: Number(row.position), units_sold: Number(row.units_sold), revenue: Number(row.revenue) })) };
}

// Controles de receta al vender: ni recetas canceladas, ni renglones de otra receta, ni mas
// piezas de las recetadas. Bloquea la receta para que dos cajas no surtan lo mismo a la vez.
async function assertPrescriptionSaleAllowed({ prescriptionId, lines, businessId, client }) {
  const linkedIds = lines.map((line) => line.prescriptionItemId).filter(Boolean);
  if (!prescriptionId && !linkedIds.length) return;

  const { rows: prescriptions } = await client.query(
    `SELECT id, status
     FROM medical_prescriptions
     WHERE business_id = $1
       AND (id = $2 OR id IN (SELECT prescription_id FROM medical_prescription_items WHERE id = ANY($3::bigint[])))
     ORDER BY id
     FOR UPDATE`,
    [businessId, prescriptionId, linkedIds]
  );
  if (prescriptions.some((row) => row.status === "cancelled")) {
    throw new ApiError(409, "La receta está cancelada y no se puede surtir");
  }
  if (prescriptions.length > 1) {
    throw new ApiError(409, "La venta mezcla medicamentos de otra receta. Cobra cada receta por separado.");
  }
  if (prescriptions[0]?.status !== "issued") return;

  const { rows: items } = await client.query(
    `SELECT mpi.id, mpi.product_id, mpi.medication_name_snapshot, ${PENDING_QUANTITY_SQL} AS pending
     FROM medical_prescription_items mpi
     WHERE mpi.prescription_id = $1`,
    [prescriptions[0].id]
  );
  for (const line of lines) {
    // Quitar el renglon y volver a escanear el producto no evita el limite: se liga a la receta.
    if (!line.prescriptionItemId && line.productId) {
      line.prescriptionItemId = Number(items.find((item) => Number(item.product_id) === Number(line.productId))?.id) || null;
    }
  }
  for (const item of items) {
    const requested = roundToScale(lines
      .filter((line) => line.prescriptionItemId === Number(item.id))
      .reduce((sum, line) => sum + line.quantity, 0), 3);
    const pending = Math.max(Number(item.pending), 0);
    if (requested > pending) {
      throw new ApiError(409, pending
        ? `De "${item.medication_name_snapshot}" solo quedan ${pending} por surtir en esta receta`
        : `"${item.medication_name_snapshot}" ya se surtió completo en esta receta`);
    }
  }
}

// Fase 5, Parte B: writes the public.* side of dispensacion —
// sale_prescription_item_links, keyed to medical_prescription_items (public),
// same convention sale_prescription_links already uses for prescription_id
// (public.* stays the master; healthcare.* is the mirror, translated
// separately below). Runs inside the sale's own transaction, so a dispensing
// failure rolls back the whole sale, same as every other write in createSale.
async function recordPrescriptionItemDispensing({ prescriptionItemId, saleItemId, saleId, productId, quantity, businessId, actor, client }) {
  const { rows: itemRows } = await client.query(
    `SELECT mpi.*, mp.patient_id, mp.status AS prescription_status
     FROM medical_prescription_items mpi
     INNER JOIN medical_prescriptions mp ON mp.id = mpi.prescription_id AND mp.business_id = $2
     WHERE mpi.id = $1`,
    [prescriptionItemId, businessId]
  );
  const prescriptionItem = itemRows[0];
  if (!prescriptionItem) throw new ApiError(404, "Prescription item not found");
  if (Number(prescriptionItem.product_id) !== Number(productId)) {
    throw new ApiError(409, "El producto de la venta no coincide con el medicamento recetado");
  }
  if (prescriptionItem.prescription_status !== "issued") {
    throw new ApiError(409, "Solo se puede dispensar de una receta emitida");
  }

  // Recetas anteriores a "solo la venta descuenta" ya movieron existencias al emitirse: se
  // regresan una sola vez, porque la venta descuenta la cantidad vendida como cualquier otra.
  if (prescriptionItem.stock_deducted) {
    const { rows: released } = await client.query(
      "UPDATE medical_prescription_items SET stock_deducted = FALSE WHERE id = $1 AND stock_deducted RETURNING quantity",
      [prescriptionItemId]
    );
    if (released[0]) {
      await client.query(
        "UPDATE products SET stock = stock + $1 WHERE id = $2 AND business_id = $3",
        [released[0].quantity, productId, businessId]
      );
    }
  }

  await client.query(
    `INSERT INTO sale_prescription_item_links (business_id, sale_item_id, prescription_item_id, quantity_dispensed, created_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [businessId, saleItemId, prescriptionItemId, quantity, actor.id]
  );

  await recordHealthcareDispensingLog({ prescriptionItem, saleId, quantity, businessId, actor, client });
}

// Fase 5, Parte B: writes the healthcare.* side — healthcare.dispensing_logs.
// batch_id is always NULL (migration 50 — no batch/lot ledger exists yet, see
// migration 41); this is forward-only, no historical backfill (same
// migration). Resolves the healthcare.prescriptions/prescription_items
// mirror via source_prescription_item_id; if it doesn't exist yet (a
// prescription that predates Fase 5 Parte A's live sync and was never edited
// since), auto-heals it via syncPrescriptionToHealthcareOnUpdate — same
// resolve-then-auto-heal-if-missing shape linkAppointmentResultingEncounter
// already uses, rather than silently skipping (which the rest of this
// codebase already treats as a bug pattern to avoid, see
// healthcareSubjectTranslation.js). If the mirror still can't be resolved
// (prescription itself no longer exists — should not happen given the FK
// above), the public sale_prescription_item_links row above still stands;
// this function simply returns without writing to dispensing_logs.
async function recordHealthcareDispensingLog({ prescriptionItem, saleId, quantity, businessId, actor, client }) {
  let itemMirrorRows = (await client.query(
    `SELECT id, prescription_id FROM healthcare.prescription_items
     WHERE source_prescription_item_id = $1 AND business_id = $2`,
    [prescriptionItem.id, businessId]
  )).rows;

  if (!itemMirrorRows[0]) {
    const { rows: fullPrescriptionRows } = await client.query(
      "SELECT * FROM medical_prescriptions WHERE id = $1 AND business_id = $2",
      [prescriptionItem.prescription_id, businessId]
    );
    const fullPrescriptionRow = fullPrescriptionRows[0];
    if (fullPrescriptionRow) {
      await syncPrescriptionToHealthcareOnUpdate(fullPrescriptionRow, actor, client);
      itemMirrorRows = (await client.query(
        `SELECT id, prescription_id FROM healthcare.prescription_items
         WHERE source_prescription_item_id = $1 AND business_id = $2`,
        [prescriptionItem.id, businessId]
      )).rows;
    }
  }

  const itemMirror = itemMirrorRows[0];
  if (!itemMirror) return;

  const subject = await resolveHealthcareSubject(prescriptionItem.patient_id, businessId, client);

  await client.query(
    `INSERT INTO healthcare.dispensing_logs (
       business_id, prescription_id, prescription_item_id, sale_id, product_id,
       batch_id, subject_type, patient_id, pet_id, dispensed_quantity,
       dispensed_by_user_id, requires_prescription, status, created_by, updated_by
     )
     VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, TRUE, 'dispensed', $10, $10)`,
    [
      businessId, itemMirror.prescription_id, itemMirror.id, saleId, prescriptionItem.product_id,
      subject.subjectType, subject.patientId, subject.petId, quantity, actor.id
    ]
  );
}

// Identifica "el mismo cobro": carrito, precio y pago. cash_received queda fuera a proposito:
// recibir otro billete no cambia la venta.
function buildSaleFingerprint(payload) {
  const items = payload.items.map((item) => JSON.stringify([
    Number(item.product_id) || null, Number(item.kit_id) || null, Number(item.quantity),
    item.unit_price === undefined ? null : Number(item.unit_price), Number(item.prescription_item_id) || null
  ])).sort();
  return createHash("sha256").update(JSON.stringify([
    items,
    payload.payment_method,
    payload.sale_type || "ticket",
    payload.customer?.name?.trim() || null,
    payload.customer?.phone?.trim() || null,
    Number(payload.initial_payment || 0),
    payload.cart_discount_type || null,
    payload.cart_discount_type ? Number(payload.cart_discount_value || 0) : 0,
    Number(payload.prescription_id) || null,
    Boolean(payload.requires_administrative_invoice),
    payload.invoice_data || null,
    ...(payload.checkout_request_id || payload.consultation_id
      ? [Number(payload.checkout_request_id) || null, Number(payload.consultation_id) || null]
      : [])
  ])).digest("hex");
}

// Venta ya registrada con esta llave, o null. El candado hace que dos peticiones simultaneas
// con la misma llave pasen una por una: la segunda ya encuentra la venta de la primera.
async function findSaleByIdempotencyKey(client, businessId, key, fingerprint) {
  await client.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))", [businessId, `sale:${key}`]);
  const { rows } = await client.query(
    "SELECT * FROM sales WHERE business_id = $1 AND idempotency_key = $2",
    [businessId, key]
  );
  const row = rows[0];
  if (!row) return null;
  const cancelled = row.status === "cancelled";
  if (cancelled || row.idempotency_hash !== fingerprint) {
    throw new ApiError(409, cancelled
      ? `La venta #${row.id} de este cobro ya fue cancelada`
      : `Este cobro ya se registró con otros datos en la venta #${row.id}`,
    { code: "SALE_KEY_CONFLICT", id: row.id, total: row.total, sale_date: row.sale_date, sale_time: row.sale_time, cancelled });
  }
  return mapSaleRow(row);
}

async function createSale(payload, user, branchId = null) {
  if (!payload.items?.length) throw new ApiError(400, "Sale requires at least one item");
  if (payload.payment_method === "credit" && !canUseCreditCollections(user?.pos_type)) throw new ApiError(409, "Credit sales are not available for this business type");
  if (payload.payment_method === "credit" && !payload.customer?.name?.trim()) throw new ApiError(400, "Customer name is required for credit sales");
  if (payload.payment_method === "credit" && (payload.initial_payment === undefined || Number(payload.initial_payment) < 0)) throw new ApiError(400, "Initial payment is required for credit sales");
  if (payload.payment_method === "cash") {
    const cashReceived = Number(payload.cash_received);
    if ((payload.cash_received !== 0 && !payload.cash_received) || Number.isNaN(cashReceived) || cashReceived <= 0) throw new ApiError(400, "Cash received must be greater than zero");
  }

  const businessId = requireActorBusinessId(user);
  const prescriptionId = payload.prescription_id ? Number(payload.prescription_id) : null;
  // Cobro de una consulta: desde la cola de caja (solicitud) o directo desde la consulta.
  const checkoutRequestId = Number(payload.checkout_request_id) || null;
  const consultationId = checkoutRequestId ? null : Number(payload.consultation_id) || null;
  // Minusculas: el UUID se compara igual en Postgres, pero hashtext distingue mayusculas.
  const idempotencyKey = payload.idempotency_key ? String(payload.idempotency_key).toLowerCase() : null;
  const fingerprint = idempotencyKey ? buildSaleFingerprint(payload) : null;
  const client = await pool.connect();
  // Tras el COMMIT se suelta la conexion: lo que sigue pide otras al pool y, con muchas cajas, se agotaba.
  let released = false;
  try {
    await client.query("BEGIN");
    if (idempotencyKey) {
      const original = await findSaleByIdempotencyKey(client, businessId, idempotencyKey, fingerprint);
      if (original) {
        await client.query("COMMIT");
        client.release();
        released = true;
        // El primer intento pudo fallar despues de guardar la venta y antes de actualizar el corte.
        await recomputeDailyCut(original.sale_date, user).catch((error) => console.error("[createSale] recomputeDailyCut error:", error.message));
        return {
          sale: original,
          warnings: [],
          receipt: {
            bank_details: original.payment_method === "transfer" ? original.transfer_snapshot : null,
            balance_due: Number(original.balance_due),
            invoice_status: original.invoice_status,
            stamp_status: original.stamp_status
          },
          replayed: true
        };
      }
    }
    let prescriptionSnapshot = null;
    if (prescriptionId) {
      const { rows: prescriptionRows } = await client.query(
        `SELECT mp.id, mp.patient_id, mp.status
         FROM medical_prescriptions mp
         WHERE mp.id = $1 AND mp.business_id = $2`,
        [prescriptionId, businessId]
      );
      if (!prescriptionRows[0]) throw new ApiError(404, "Receta no encontrada");
      prescriptionSnapshot = prescriptionRows[0];

      // A sale generated from a prescription bills/collects money against the
      // patient's responsible party — patients.client_id is optional at
      // creation (a rescued animal pending adoption has no owner yet, see
      // migration 25), but it must be resolved by the time money changes
      // hands here, or the sale/receipt has no one to bill.
      const { rows: billingPatientRows } = await client.query(
        "SELECT client_id FROM patients WHERE id = $1 AND business_id = $2",
        [prescriptionSnapshot.patient_id, businessId]
      );
      // En giros de pacientes humanos el paciente es quien paga: no lleva responsable.
      if (!billingPatientRows[0]?.client_id && !usesHumanPatientsOnly(user?.pos_type)) {
        throw new ApiError(400, "Este paciente no tiene responsable asignado. Asignalo antes de generar una consulta facturable o venta.");
      }
    }
    const regularItems = payload.items.filter((item) => item.product_id && !item.kit_id);
    const kitItems = payload.items.filter((item) => item.kit_id && !item.product_id);

    const productIds = regularItems.map((item) => item.product_id).filter(Boolean);
    const { rows: productRows } = productIds.length > 0
      ? await client.query(
          `WITH sales_21 AS (
             SELECT si.product_id, COALESCE(SUM(si.quantity), 0) AS recent_units_sold
             FROM sale_items si
             INNER JOIN sales s ON s.id = si.sale_id AND s.business_id = si.business_id
             WHERE s.business_id = $2
               AND COALESCE(s.status, 'completed') <> 'cancelled'
               AND s.sale_date >= CURRENT_DATE - INTERVAL '21 days'
             GROUP BY si.product_id
           )
           SELECT products.*, COALESCE(sales_21.recent_units_sold, 0) AS recent_units_sold
           FROM products
           LEFT JOIN sales_21 ON sales_21.product_id = products.id
           WHERE products.id = ANY($1::int[]) AND products.business_id = $2`,
          [productIds, businessId]
        )
      : { rows: [] };
    const productsMap = new Map(productRows.map((product) => [product.id, product]));
    const warnings = [];
    // Restaurante no controla existencias: la venta directa no avisa ni descuenta.
    const tracksStock = controlsStock(user?.pos_type);
    const normalizedItems = [];
    let total = 0;
    let totalCost = 0;
    let consultationAmount = null;

    // --- Regular product items (unchanged flow) ---
    for (const item of regularItems) {
      const product = productsMap.get(item.product_id);
      if (!product) throw new ApiError(404, `Product ${item.product_id} not found`);
      if (!product.is_active || product.status !== "activo") throw new ApiError(409, "Producto inactivo, contactar proveedor");
      const unit = normalizeSaleUnit(product.unidad_de_venta);
      const quantity = validateSaleQuantity(item.quantity, unit);
      if (tracksStock && Number(product.stock) < quantity) warnings.push(`Insufficient stock for ${product.name}. Current stock: ${product.stock}`);

      const nearExpiry = Boolean(product.expires_at) && new Date(product.expires_at) <= new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
      const activeDiscountPrice = computeDiscountedPrice(product);
      const effectivePrice = activeDiscountPrice !== null
        ? activeDiscountPrice
        : product.liquidation_price !== null && ((Number(product.recent_units_sold || 0) === 0 && isOlderThan21Days(product.created_at)) || nearExpiry)
          ? product.liquidation_price
          : product.price;
      // Server decides the price; only the vet consultation service (catalog price $0) takes a captured amount (>= 0).
      const isVariablePriceService = String(product.sku || "").toUpperCase() === VARIABLE_PRICE_SERVICE_SKU;
      const unitPrice = normalizeMoneyValue(isVariablePriceService ? (item.unit_price ?? effectivePrice) : effectivePrice, "Unit price");
      const unitCost = normalizeMoneyValue(product.cost_price || 0, "Unit cost");
      const subtotal = multiplyMoney(unitPrice, quantity);
      if (isVariablePriceService) consultationAmount = (consultationAmount || 0) + subtotal;
      total = roundToScale(total + subtotal, 5);
      totalCost = roundToScale(totalCost + multiplyMoney(unitCost, quantity), 5);

      // Fase 5, Parte B: opt-in per line — a regular sale never sets this, so
      // it never changes behavior. Only present when the frontend explicitly
      // attaches this line to a prescribed medication (dispensacion).
      let prescriptionItemId = null;
      if (item.prescription_item_id !== undefined && item.prescription_item_id !== null && item.prescription_item_id !== "") {
        prescriptionItemId = Number(item.prescription_item_id);
        if (!Number.isInteger(prescriptionItemId) || prescriptionItemId <= 0) {
          throw new ApiError(400, "Prescription item is invalid");
        }
      }

      const { displayUnit, displayQuantity } = normalizeDisplayQuantity(item.display_unit, item.display_quantity);

      normalizedItems.push({ productId: product.id, quantity, unitPrice, unitCost, subtotal, unidadDeVenta: unit, productName: product.name, kitId: null, prescriptionItemId, displayUnit, displayQuantity });
    }

    // --- Kit items ---
    for (const item of kitItems) {
      const kitId = Number(item.kit_id);
      const quantity = Number(item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) throw new ApiError(400, "La cantidad del kit debe ser mayor a cero");
      if (!Number.isInteger(quantity)) throw new ApiError(400, "La cantidad de un kit debe ser un número entero");

      // Server-side price recalculation: never trust prices from the client for the same
      // reason the existing flow uses buildEffectivePriceCase/computeDiscountedPrice —
      // the frontend may be stale, manipulated, or racing with an in-flight discount change.
      const unitPrice = await calculateKitPrice(businessId, kitId, client);
      const subtotal = multiplyMoney(unitPrice, quantity);
      total = roundToScale(total + subtotal, 5);
      // Kit cost: sum of component costs fetched fresh from DB
      const { rows: componentRows } = await client.query(
        `SELECT p.cost_price, pki.quantity AS component_qty
         FROM product_kit_items pki
         INNER JOIN products p ON p.id = pki.product_id AND p.business_id = pki.business_id
         WHERE pki.kit_id = $1 AND pki.business_id = $2`,
        [kitId, businessId]
      );
      const unitCost = componentRows.reduce((acc, r) => acc + Number(r.cost_price || 0) * Number(r.component_qty), 0);
      totalCost = roundToScale(totalCost + multiplyMoney(unitCost, quantity), 5);

      const { rows: kitNameRows } = await client.query(
        "SELECT name FROM product_kits WHERE id = $1 AND business_id = $2",
        [kitId, businessId]
      );
      if (!kitNameRows[0]) throw new ApiError(404, `Kit ${kitId} not found`);

      // Kits never support prescription_item_id — a kit bundles several
      // products, it doesn't map cleanly to one prescribed medication line.
      const { displayUnit, displayQuantity } = normalizeDisplayQuantity(item.display_unit, item.display_quantity);

      normalizedItems.push({ productId: null, kitId, quantity, unitPrice, unitCost, subtotal, unidadDeVenta: "pieza", productName: kitNameRows[0].name, prescriptionItemId: null, displayUnit, displayQuantity });
    }

    const chargesConsultation = consultationAmount !== null;
    const checkoutRequest = checkoutRequestId || consultationId
      ? await lockCheckoutForSale({ client, businessId, requestId: checkoutRequestId, consultationId, chargesConsultation })
      : null;
    await assertPrescriptionSaleAllowed({ prescriptionId, lines: normalizedItems, businessId, client });

    const cartDiscountType = payload.cart_discount_type || null;
    const cartDiscountValue = Number(payload.cart_discount_value || 0);
    let cartDiscountAmount = 0;

    if (cartDiscountType && cartDiscountValue > 0 && !canApplyDiscount(user.role)) {
      throw new ApiError(403, "No tienes permiso para aplicar descuentos");
    }

    if (cartDiscountType === "percentage" && cartDiscountValue > 0) {
      cartDiscountAmount = roundMoney(total * cartDiscountValue / 100);
    } else if (cartDiscountType === "fixed" && cartDiscountValue > 0) {
      cartDiscountAmount = roundMoney(Math.min(cartDiscountValue, total));
    }

    const totalFinal = roundMoney(Math.max(0, total - cartDiscountAmount));

    const saleType = payload.sale_type || "ticket";
    const requiresAdministrativeInvoice = Boolean(payload.requires_administrative_invoice);
    const initialPaymentRaw = normalizeMoneyValue(payload.initial_payment || 0, "Initial payment");
    const initialPayment = payload.payment_method === "credit" ? roundMoney(initialPaymentRaw) : initialPaymentRaw;
    const cashReceived = payload.payment_method === "cash" ? normalizeMoneyValue(payload.cash_received, "Cash received") : null;
    if (payload.payment_method === "cash" && cashReceived < totalFinal) throw new ApiError(400, "Cash received must cover the sale total");
    if (payload.payment_method === "credit" && initialPayment > totalFinal) throw new ApiError(400, "El anticipo no puede ser mayor al total de la venta");
    const balanceDue = payload.payment_method === "credit"
      ? normalizeBalanceDue(totalFinal - initialPayment)
      : 0;
    const customerName = payload.customer?.name?.trim() || null;
    const customerPhone = payload.customer?.phone?.trim() || null;
    let invoiceData = saleType === "invoice" ? payload.invoice_data || {} : {};
    let companyProfile = null;
    let stampMovement = null;
    let stampSnapshot = {};
    let transferSnapshot = {};
    let invoiceStatus = "not_requested";
    let stampStatus = "not_applicable";

    if (payload.payment_method === "transfer") {
      companyProfile = await getActiveCompanyProfile(user, client);
      transferSnapshot = companyProfile ? { bank: companyProfile.bank_name || null, clabe: companyProfile.bank_clabe || null, beneficiary: companyProfile.bank_beneficiary || null } : {};
    }
    if (saleType === "invoice" && !requiresAdministrativeInvoice) {
      companyProfile = companyProfile || await getActiveCompanyProfile(user, client);
      if (!hasCompleteFiscalProfile(companyProfile)) throw new ApiError(409, "Fiscal profile is incomplete");
      if (Number(companyProfile.stamps_available || 0) <= 0) throw new ApiError(409, "No invoice stamps available");
      invoiceData = { ...invoiceData, company_profile: { id: companyProfile.id, rfc: companyProfile.fiscal_rfc, razon_social: companyProfile.fiscal_business_name, regimen_fiscal: companyProfile.fiscal_regime, direccion_fiscal: companyProfile.fiscal_address, pac_provider: companyProfile.pac_provider, pac_mode: companyProfile.pac_mode } };
      stampSnapshot = { profile_id: companyProfile.id, balance_before: Number(companyProfile.stamps_available || 0), balance_after: Math.max(Number(companyProfile.stamps_available || 0) - 1, 0), used_before: Number(companyProfile.stamps_used || 0), used_after: Number(companyProfile.stamps_used || 0) + 1 };
      const { rows: movementRows } = await client.query(
        `INSERT INTO company_stamp_movements (company_profile_id, movement_type, quantity, balance_before, balance_after, note, created_by, business_id)
         VALUES ($1, 'consume', 1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [companyProfile.id, stampSnapshot.balance_before, stampSnapshot.balance_after, "Prepared invoice stamp consumption for sale", user.id, businessId]
      );
      stampMovement = movementRows[0];
      await client.query(
        `UPDATE company_profiles
         SET stamps_available = $1, stamps_used = $2, updated_by = $3, updated_at = NOW()
         WHERE id = $4 AND business_id = $5`,
        [stampSnapshot.balance_after, stampSnapshot.used_after, user.id, companyProfile.id, businessId]
      );
      invoiceStatus = "pending";
      stampStatus = "consumed";
    }

    // Links sale to client catalog when payment is credit
    let clientId = null;
    if (payload.payment_method === "credit" && customerName) {
      const catalogClient = await findOrCreateClient(businessId, { name: customerName, phone: customerPhone }, client).catch(() => null);
      clientId = catalogClient?.id ?? null;
    }

    let creditRows = [];
    if (payload.payment_method === "credit" && clientId !== null) {
      const { rows: fetchedCreditRows } = await client.query(
        `SELECT credit_limit, credit_days FROM clients WHERE id = $1 AND business_id = $2`,
        [clientId, businessId]
      );
      creditRows = fetchedCreditRows;
      const creditLimit = creditRows[0]?.credit_limit ?? null;
      if (creditLimit !== null) {
        const { rows: debtRows } = await client.query(
          `SELECT COALESCE(SUM(balance_due), 0) AS deuda_actual
           FROM sales
           WHERE client_id = $1
             AND business_id = $2
             AND status = 'completed'
             AND payment_method = 'credit'
             AND balance_due > 0`,
          [clientId, businessId]
        );
        const deudaActual = Number(debtRows[0]?.deuda_actual || 0);
        if (deudaActual + totalFinal > Number(creditLimit)) {
          throw new ApiError(400, "El cliente ha alcanzado su límite de crédito");
        }
      }
    }

    let dueDateStr = null;
    if (payload.payment_method === "credit") {
      const creditDays = Number(creditRows[0]?.credit_days || 0) || 30;
      const base = new Date(getMexicoCityDate());
      base.setDate(base.getDate() + creditDays);
      dueDateStr = base.toISOString().slice(0, 10);
    }

    const safeSaleTime = getMexicoCityTime();
    const { rows: saleRows } = await client.query(
      `INSERT INTO sales (
        user_id, business_id, payment_method, sale_type, subtotal, total, total_cost, customer_name, customer_phone,
        initial_payment, balance_due, invoice_data, notes, company_profile_id, transfer_snapshot, invoice_status,
        stamp_status, stamp_movement_id, stamp_snapshot, sale_date, sale_time, created_at, requires_administrative_invoice, status,
        branch_id, client_id, cart_discount_type, cart_discount_value, cart_discount_amount, due_date,
        idempotency_key, idempotency_hash
      )
      VALUES ($1, $2, $3, $4, $5, $24, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, CURRENT_TIMESTAMP, $21, 'completed', $22, $23, $25, $26, $27, $28, $29, $30)
      RETURNING *`,
      [user.id, businessId, payload.payment_method || "cash", saleType, total, totalCost, customerName, customerPhone, initialPayment, balanceDue, JSON.stringify(invoiceData), payload.notes || "", companyProfile?.id || null, JSON.stringify(transferSnapshot), invoiceStatus, stampStatus, stampMovement?.id || null, JSON.stringify(stampSnapshot), getMexicoCityDate(), safeSaleTime, requiresAdministrativeInvoice, branchId, clientId, totalFinal, cartDiscountType, cartDiscountValue, cartDiscountAmount, dueDateStr, idempotencyKey, fingerprint]
    );
    const sale = mapSaleRow(saleRows[0]);

    if (cartDiscountType && cartDiscountAmount > 0) {
      await saveAuditLog({
        business_id: businessId,
        usuario_id: user.id,
        modulo: "sales",
        accion: "apply_manual_discount",
        entidad_tipo: "sale",
        entidad_id: sale.id,
        detalle_anterior: {},
        detalle_nuevo: { cart_discount_type: cartDiscountType, cart_discount_value: cartDiscountValue, cart_discount_amount: cartDiscountAmount },
        motivo: ""
      }, { client });
    }

    if (stampMovement?.id) {
      await client.query("UPDATE company_stamp_movements SET related_sale_id = $1 WHERE id = $2 AND business_id = $3", [sale.id, stampMovement.id, businessId]);
    }

    const regularLines = normalizedItems.filter((item) => !item.kitId);
    const kitLines = normalizedItems.filter((item) => item.kitId);

    // Items needing dispensacion must come back with their own sale_item.id,
    // which a batched INSERT...SELECT...RETURNING cannot correlate reliably
    // (RETURNING only exposes the target table's columns, not an extra
    // unnest ordinal), so they keep the original one-row-at-a-time insert.
    // Everything else (the common case) is batched.
    const regularLinesWithPrescription = regularLines.filter((item) => item.prescriptionItemId);
    const regularLinesWithoutPrescription = regularLines.filter((item) => !item.prescriptionItemId);

    // Stock deductions are aggregated per product_id before the batched UPDATE:
    // UPDATE...FROM picks an arbitrary matching source row when a target row
    // joins more than once, so two VALUES rows for the same product would
    // silently drop one deduction instead of summing them.
    const regularStockDeductions = new Map();
    for (const item of regularLines) {
      regularStockDeductions.set(item.productId, (regularStockDeductions.get(item.productId) || 0) + item.quantity);
    }

    if (regularLinesWithoutPrescription.length > 0) {
      await client.query(
        `INSERT INTO sale_items (sale_id, product_id, business_id, quantity, unit_price, unit_cost, subtotal, unidad_de_venta, product_name_snapshot, display_unit, display_quantity)
         SELECT $1, v.product_id, $2, v.quantity, v.unit_price, v.unit_cost, v.subtotal, v.unidad_de_venta, v.product_name_snapshot, v.display_unit, v.display_quantity
         FROM unnest($3::int[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[], $8::text[], $9::text[], $10::text[], $11::numeric[])
           AS v(product_id, quantity, unit_price, unit_cost, subtotal, unidad_de_venta, product_name_snapshot, display_unit, display_quantity)`,
        [
          sale.id,
          businessId,
          regularLinesWithoutPrescription.map((item) => item.productId),
          regularLinesWithoutPrescription.map((item) => item.quantity),
          regularLinesWithoutPrescription.map((item) => item.unitPrice),
          regularLinesWithoutPrescription.map((item) => item.unitCost),
          regularLinesWithoutPrescription.map((item) => item.subtotal),
          regularLinesWithoutPrescription.map((item) => item.unidadDeVenta),
          regularLinesWithoutPrescription.map((item) => item.productName),
          regularLinesWithoutPrescription.map((item) => item.displayUnit),
          regularLinesWithoutPrescription.map((item) => item.displayQuantity)
        ]
      );
    }

    // Fase 5, Parte B: dispensacion — opt-in per line, only runs when the
    // sale_item explicitly declared prescription_item_id. A normal sale
    // never sets this and never reaches this branch.
    for (const item of regularLinesWithPrescription) {
      const { rows: saleItemRows } = await client.query(
        `INSERT INTO sale_items (sale_id, product_id, business_id, quantity, unit_price, unit_cost, subtotal, unidad_de_venta, product_name_snapshot, display_unit, display_quantity)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id`,
        [sale.id, item.productId, businessId, item.quantity, item.unitPrice, item.unitCost, item.subtotal, item.unidadDeVenta, item.productName, item.displayUnit, item.displayQuantity]
      );
      await recordPrescriptionItemDispensing({
        prescriptionItemId: item.prescriptionItemId,
        saleItemId: saleItemRows[0].id,
        saleId: sale.id,
        productId: item.productId,
        quantity: item.quantity,
        businessId,
        actor: user,
        client
      });
    }

    // Kit sale: one sale_items row with kit_id, product_id NULL. Kept
    // per-kit (kits never carry prescription_item_id) since a kit line also
    // needs its own component lookup before its stock deduction can be added
    // to the aggregate below.
    const kitStockDeductions = new Map();
    for (const item of kitLines) {
      await client.query(
        `INSERT INTO sale_items (sale_id, kit_id, product_id, business_id, quantity, unit_price, unit_cost, subtotal, unidad_de_venta, product_name_snapshot, display_unit, display_quantity)
         VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [sale.id, item.kitId, businessId, item.quantity, item.unitPrice, item.unitCost, item.subtotal, item.unidadDeVenta, item.productName, item.displayUnit, item.displayQuantity]
      );
      const { rows: kitComponentRows } = await client.query(
        "SELECT product_id, quantity AS component_qty FROM product_kit_items WHERE kit_id = $1 AND business_id = $2",
        [item.kitId, businessId]
      );
      for (const component of kitComponentRows) {
        const deduct = multiplyMoney(Number(component.component_qty), item.quantity);
        kitStockDeductions.set(component.product_id, (kitStockDeductions.get(component.product_id) || 0) + deduct);
      }
    }

    // Deduct stock in two batched UPDATEs (negative allowed, same as before).
    if (tracksStock && regularStockDeductions.size > 0) {
      await client.query(
        `UPDATE products SET stock = stock - v.qty
         FROM unnest($1::int[], $2::numeric[]) AS v(id, qty)
         WHERE products.id = v.id AND products.business_id = $3`,
        [[...regularStockDeductions.keys()], [...regularStockDeductions.values()], businessId]
      );
    }
    if (tracksStock && kitStockDeductions.size > 0) {
      await client.query(
        `UPDATE products SET stock = stock - v.qty
         FROM unnest($1::int[], $2::numeric[]) AS v(id, qty)
         WHERE products.id = v.id AND products.business_id = $3`,
        [[...kitStockDeductions.keys()], [...kitStockDeductions.values()], businessId]
      );
    }

    if (requiresAdministrativeInvoice) {
      const administrativeInvoice = await createAdministrativeInvoiceFromSale({
        client,
        actor: user,
        sale,
        items: normalizedItems.map((item) => ({
          product_id: item.productId,
          product_name: item.productName,
          quantity: item.quantity,
          unidad_de_venta: item.unidadDeVenta,
          unit_price: item.unitPrice,
          subtotal: item.subtotal
        })),
        customer: {
          customer_name: customerName,
          rfc: payload.invoice_data?.client?.rfc || "",
          email: payload.invoice_data?.client?.correo || "",
          phone: payload.invoice_data?.client?.telefono || customerPhone || "",
          fiscal_regime: payload.invoice_data?.client?.regimen_fiscal || "",
          fiscal_data: payload.invoice_data?.client || {},
          observations: payload.notes || ""
        }
      });

      await client.query(
        "UPDATE sales SET administrative_invoice_id = $1 WHERE id = $2 AND business_id = $3",
        [administrativeInvoice.id, sale.id, businessId]
      );
      sale.administrative_invoice_id = administrativeInvoice.id;
    }

    if (prescriptionId) {
      await client.query(
        `INSERT INTO sale_prescription_links (business_id, prescription_id, sale_id, created_by)
         VALUES ($1, $2, $3, $4)`,
        [businessId, prescriptionId, sale.id, user.id]
      );
    }

    if (checkoutRequest || (consultationId && chargesConsultation)) {
      await completeCheckoutForSale({ client, businessId, request: checkoutRequest, consultationId, prescriptionId, consultationAmount, saleId: sale.id, actor: user });
    }

    await emitActorAutomationEvent(user, "sale_created", {
      sale_id: sale.id,
      payment_method: sale.payment_method,
      sale_type: sale.sale_type,
      total: Number(sale.total),
      total_cost: Number(sale.total_cost || totalCost),
      balance_due: Number(sale.balance_due || balanceDue),
      items_count: normalizedItems.length,
      requires_administrative_invoice: Boolean(requiresAdministrativeInvoice)
    }, { client });

    await client.query("COMMIT");
    client.release();
    released = true;
    // La venta ya se guardo: un fallo aqui no debe contestar error, o el cajero cree que no se cobro.
    await recomputeDailyCut(sale.sale_date, user).catch((error) => console.error("[createSale] recomputeDailyCut error:", error.message));
    await ensureLowStockRemindersForProductIds(normalizedItems.map((item) => item.productId).filter(Boolean), user).catch((error) => console.error("[createSale] lowStockReminders error:", error.message));
    await ensureAutomaticReminders(user).catch((error) => console.error("[createSale] automaticReminders error:", error.message));

    sale.requires_administrative_invoice = requiresAdministrativeInvoice;
    await saveAuditLog({
      business_id: businessId,
      usuario_id: user.id,
      modulo: "sales",
      accion: "create_sale",
      entidad_tipo: "sale",
      entidad_id: sale.id,
      detalle_anterior: {},
      detalle_nuevo: {
        entity: "sale",
        entity_id: sale.id,
        snapshot: {
          ...sale,
          items: normalizedItems.map((item) => ({
            product_id: item.productId,
            quantity: item.quantity,
            unit_price: item.unitPrice,
            unit_cost: item.unitCost,
            subtotal: item.subtotal,
            unidad_de_venta: item.unidadDeVenta
          }))
        },
        version: 1
      },
      motivo: user?.support_context?.reason || payload.notes || "",
      metadata: buildSaleAuditMetadata(user, { warnings_count: warnings.length, prescription_id: prescriptionId || null })
    }, { strict: false });
    if (prescriptionId) {
      await saveAuditLog({
        business_id: businessId,
        usuario_id: user.id,
        modulo: "clinical",
        accion: "generate_sale_from_prescription",
        entidad_tipo: "medical_prescription",
        entidad_id: prescriptionId,
        detalle_nuevo: { sale_id: sale.id },
        metadata: { patient_id: prescriptionSnapshot?.patient_id || null }
      }, { strict: false });
    }
    return { sale, warnings, receipt: { bank_details: payload.payment_method === "transfer" ? transferSnapshot : null, balance_due: balanceDue, invoice_status: invoiceStatus, stamp_status: stampStatus } };
  } catch (error) {
    if (!released) await client.query("ROLLBACK");
    throw error;
  } finally {
    if (!released) client.release();
  }
}

async function cancelSale(saleId, reason, actor) {
  const businessId = requireActorBusinessId(actor);
  const trimmedReason = String(reason || "").trim();
  if (!trimmedReason) throw new ApiError(400, "Cancellation reason is required");

  const today = getMexicoCityDate();
  const client = await pool.connect();
  let updatedSale;

  try {
    await client.query("BEGIN");
    const { rows: saleRows } = await client.query(
      `SELECT *
       FROM sales
       WHERE id = $1 AND business_id = $2
       FOR UPDATE`,
      [saleId, businessId]
    );
    const sale = saleRows[0];
    if (!sale) throw new ApiError(404, "Sale not found");
    if ((sale.status || "completed") === "cancelled") throw new ApiError(409, "Sale is already cancelled");
    if (sale.sale_date !== today) {
      throw new ApiError(409, "Only current day sales can be cancelled");
    }

    const { rows: paymentRows } = await client.query(
      `SELECT COUNT(*)::int AS total
       FROM credit_payments
       WHERE sale_id = $1 AND business_id = $2`,
      [saleId, businessId]
    );
    if (Number(paymentRows[0]?.total || 0) > 0) {
      throw new ApiError(409, "Sale already has credit payments and cannot be cancelled");
    }

    // Returned units already went back to stock (or will on approval); cancelling would add them twice.
    const { rows: returnRows } = await client.query(
      `SELECT status FROM returns
       WHERE sale_id = $1 AND business_id = $2 AND status IN ('approved', 'pending')`,
      [saleId, businessId]
    );
    if (returnRows.length > 0) {
      throw new ApiError(409, returnRows.some((row) => row.status === "pending")
        ? "La venta tiene una devolución pendiente. Apruébala o recházala antes de cancelar."
        : "La venta ya tiene devoluciones y no se puede cancelar. Registra la devolución de los productos restantes.");
    }

    const { rows: itemRows } = await client.query(
      `SELECT id, product_id, quantity, unidad_de_venta
       FROM sale_items
       WHERE sale_id = $1 AND business_id = $2
       ORDER BY id ASC`,
      [saleId, businessId]
    );

    // Restaurante no descuenta existencias al vender, asi que cancelar no las regresa.
    const restoredItems = controlsStock(actor.pos_type) ? itemRows.filter((item) => item.product_id) : [];
    for (const item of restoredItems) {
      await client.query(
        `UPDATE products
         SET stock = stock + $1, updated_at = NOW()
         WHERE id = $2 AND business_id = $3`,
        [item.quantity, item.product_id, businessId]
      );
    }
    if (controlsStock(actor.pos_type)) {
      // shortcut: usa la receta actual del kit (la venta no la guarda), guardar los componentes por venta si se editan kits el mismo dia.
      const { rows: restoredComponents } = await client.query(
        `UPDATE products
         SET stock = stock + k.quantity, updated_at = NOW()
         FROM (
           SELECT pki.product_id, SUM(pki.quantity * si.quantity) AS quantity
           FROM sale_items si
           INNER JOIN product_kit_items pki ON pki.kit_id = si.kit_id AND pki.business_id = si.business_id
           WHERE si.sale_id = $1 AND si.business_id = $2
           GROUP BY pki.product_id
         ) k
         WHERE products.id = k.product_id AND products.business_id = $2
         RETURNING products.id AS product_id, k.quantity`,
        [saleId, businessId]
      );
      restoredItems.push(...restoredComponents);
    }

    const { rows: updatedRows } = await client.query(
      `UPDATE sales
       SET status = 'cancelled',
           cancellation_reason = $1,
           cancelled_by = $2,
           cancelled_at = NOW()
       WHERE id = $3
         AND business_id = $4
         AND COALESCE(status, 'completed') <> 'cancelled'
       RETURNING *`,
      [trimmedReason, actor.id, saleId, businessId]
    );
    updatedSale = updatedRows[0];
    if (!updatedSale) {
      throw new ApiError(409, "Sale could not be cancelled");
    }
    await reopenCheckoutForCancelledSale({ client, businessId, saleId, reason: trimmedReason, actor });

    await saveAuditLog({
      business_id: businessId,
      usuario_id: actor.id,
      modulo: "sales",
      accion: "cancel_sale",
      entidad_tipo: "sale",
      entidad_id: saleId,
      detalle_anterior: { entity: "sale", entity_id: saleId, snapshot: mapSaleRow(sale), version: 1 },
      detalle_nuevo: { entity: "sale", entity_id: saleId, snapshot: mapSaleRow(updatedSale), restored_items: restoredItems, version: 1 },
      motivo: trimmedReason,
      metadata: buildSaleAuditMetadata(actor, { restored_stock_items: restoredItems.length })
    }, { client });

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  await recomputeDailyCut(updatedSale.sale_date, actor).catch((error) => console.error("[cancelSale] recomputeDailyCut error:", error.message));
  return mapSaleRow(updatedSale);
}

async function getRecentProductsByUser(userId, businessId, limit = 9) {
  const result = await pool.query(
    `SELECT p.id, p.name, p.barcode, p.sku, p.price, p.stock,
            p.category, p.unidad_de_venta, p.status, p.is_active,
            p.image_path, latest.last_sold_at
     FROM (
       SELECT si.product_id, MAX(s.created_at) AS last_sold_at
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE s.user_id = $1
         AND s.business_id = $2
       GROUP BY si.product_id
     ) AS latest
     JOIN products p ON p.id = latest.product_id
     WHERE p.is_active = true
       AND (p.status IS NULL OR p.status = 'activo')
     ORDER BY latest.last_sold_at DESC
     LIMIT $3`,
    [userId, businessId, limit]
  );
  return result.rows;
}

module.exports = {
  listSales, listRecentSales, getSaleDetail, getSalesTrends, createSale, cancelSale,
  buildValidSaleStatusClause, getRecentProductsByUser,
  // exported for unit testing only (Fase 5, Parte B — dispensacion)
  assertPrescriptionSaleAllowed,
  recordPrescriptionItemDispensing,
  buildSaleFingerprint
};
