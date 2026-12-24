const ExcelJS = require("exceljs");
const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const { requireActorBusinessId } = require("../utils/tenant");
const { getMexicoCityDate, getMonthRange } = require("../utils/timezone");
const { normalizeBusinessDate } = require("../utils/businessDate");
const { normalizeRole } = require("../utils/roles");
const { saveAuditLog } = require("./auditLogService");

const VALID_SALE_STATUS_SQL = "COALESCE(sales.status, 'completed') <> 'cancelled'";
const VALID_CREDIT_SALE_STATUS_SQL = "COALESCE(v.status, 'completed') <> 'cancelled'";

function isSchemaError(error) {
  return ["42P01", "42703", "42704"].includes(String(error?.code || ""));
}

function getLocalIsoDate() {
  return getMexicoCityDate();
}

function normalizeMonthRange(month) {
  return getMonthRange(month);
}

const CUT_METRICS_CTE_SQL = `
  WITH sale_rows AS (
    SELECT
      sales.sale_date::date AS cut_date,
      sales.user_id AS sale_user_id,
      users.full_name AS cashier_name,
      COALESCE(sales.payment_method, 'cash') AS payment_method,
      GREATEST(COALESCE(sales.total, 0), 0) AS sale_total,
      GREATEST(COALESCE(sales.total_cost, 0), 0) AS sale_total_cost,
      LEAST(
        GREATEST(COALESCE(sales.initial_payment, 0), 0),
        GREATEST(COALESCE(sales.total, 0), 0)
      ) AS initial_payment_amount,
      CASE WHEN sales.sale_type = 'invoice' THEN 1 ELSE 0 END AS invoice_count,
      CASE WHEN sales.sale_type = 'ticket' THEN 1 ELSE 0 END AS ticket_count,
      CASE WHEN sales.sale_type = 'invoice' AND sales.stamp_status = 'consumed' THEN 1 ELSE 0 END AS timbres_usados,
      COALESCE(NULLIF(sales.stamp_snapshot->>'available_after', '')::NUMERIC, company_profiles.stamps_available::NUMERIC) AS timbres_restantes,
      split.has_split,
      split.card_amount AS split_card_amount,
      split.transfer_amount AS split_transfer_amount
    FROM sales
    INNER JOIN users ON users.id = sales.user_id AND users.business_id = sales.business_id
    LEFT JOIN company_profiles ON company_profiles.id = sales.company_profile_id AND company_profiles.business_id = sales.business_id
    -- Restaurant sales paid with several methods: card/transfer at their amount, cash takes the rest (change is cash).
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*) > 0 AS has_split,
        COALESCE(SUM(rp.amount) FILTER (WHERE rp.payment_method = 'card'), 0) AS card_amount,
        COALESCE(SUM(rp.amount) FILTER (WHERE rp.payment_method = 'transfer'), 0) AS transfer_amount
      FROM restaurant_payments rp
      WHERE rp.sale_id = sales.id AND rp.business_id = sales.business_id
    ) split ON TRUE
    WHERE sales.business_id = $1
      AND ${VALID_SALE_STATUS_SQL}
  ),
  payment_rows AS (
    SELECT
      p.payment_date::date AS cut_date,
      v.user_id AS sale_user_id,
      users.full_name AS cashier_name,
      COALESCE(p.payment_method, 'cash') AS payment_method,
      GREATEST(COALESCE(p.amount, 0), 0) AS payment_amount
    FROM credit_payments p
    INNER JOIN sales v ON v.id = p.sale_id AND v.business_id = p.business_id
    INNER JOIN users ON users.id = v.user_id AND users.business_id = v.business_id
    WHERE p.business_id = $1
      AND v.payment_method = 'credit'
      AND ${VALID_CREDIT_SALE_STATUS_SQL}
  ),
  return_rows AS (
    -- Approved on the approval day. Cash refunds subtract from cash; exchanges add what was charged with its
    -- method or subtract what was handed back in cash. Exchanges before migration 67 have no difference: ignored.
    SELECT
      returns.authorized_at::date AS cut_date,
      returns.initiated_by AS sale_user_id,
      users.full_name AS cashier_name,
      CASE
        WHEN returns.resolution_type = 'exchange' THEN returns.exchange_difference
        ELSE -GREATEST(COALESCE(returns.total_returned, 0), 0)
      END AS net_amount,
      COALESCE(returns.exchange_difference_payment_method, 'cash') AS payment_method,
      COALESCE((
        SELECT SUM(ri.quantity_returned * COALESCE(si.unit_cost, 0))
        FROM return_items ri
        INNER JOIN sale_items si ON si.id = ri.sale_item_id AND si.business_id = ri.business_id
        WHERE ri.return_id = returns.id AND ri.restock = TRUE
      ), 0) - COALESCE((
        SELECT SUM(ei.quantity * COALESCE(ei.unit_cost, 0))
        FROM exchange_items ei
        WHERE ei.return_id = returns.id AND returns.resolution_type = 'exchange'
      ), 0) AS recovered_cost
    FROM returns
    INNER JOIN sales ON sales.id = returns.sale_id AND sales.business_id = returns.business_id
    LEFT JOIN users ON users.id = returns.initiated_by AND users.business_id = returns.business_id
    WHERE returns.business_id = $1
      AND returns.status = 'approved'
      AND (returns.resolution_type = 'refund_cash'
        OR (returns.resolution_type = 'exchange' AND returns.exchange_difference IS NOT NULL))
      AND returns.authorized_at IS NOT NULL
      AND ${VALID_SALE_STATUS_SQL}
  ),
  restock_rows AS (
    SELECT
      expenses.date::date AS cut_date,
      GREATEST(COALESCE(expenses.amount, 0), 0) AS inventory_restock_component
    FROM expenses
    WHERE expenses.business_id = $1
      AND expenses.is_voided = FALSE
      AND COALESCE(expenses.movement_type, 'general_expense') = 'inventory_restock'
  ),
  expense_rows AS (
    SELECT
      expenses.date::date AS cut_date,
      GREATEST(COALESCE(expenses.amount, 0), 0) AS expense_component
    FROM expenses
    WHERE expenses.business_id = $1
      AND expenses.is_voided = FALSE
      -- Only cash leaves the drawer; card/transfer expenses (any movement_type) don't.
      AND COALESCE(expenses.payment_method, 'cash') = 'cash'
  ),
  cashflow AS (
    SELECT
      sale_rows.cut_date,
      sale_rows.sale_user_id,
      sale_rows.cashier_name,
      CASE
        WHEN sale_rows.has_split THEN GREATEST(sale_rows.sale_total - sale_rows.split_card_amount - sale_rows.split_transfer_amount, 0)
        -- shortcut: sales.initial_payment has no payment method, assumed cash; needs its own column to split.
        WHEN sale_rows.payment_method = 'credit' THEN sale_rows.initial_payment_amount
        WHEN sale_rows.payment_method = 'cash' THEN sale_rows.sale_total
        ELSE 0
      END AS cash_real_component,
      CASE
        WHEN sale_rows.has_split THEN GREATEST(sale_rows.sale_total - sale_rows.split_card_amount - sale_rows.split_transfer_amount, 0)
        WHEN sale_rows.payment_method = 'cash' THEN sale_rows.sale_total
        ELSE 0
      END AS cash_total_component,
      CASE
        WHEN sale_rows.has_split THEN sale_rows.split_card_amount
        WHEN sale_rows.payment_method = 'card' THEN sale_rows.sale_total
        ELSE 0
      END AS card_total_component,
      CASE
        WHEN sale_rows.has_split THEN sale_rows.split_transfer_amount
        WHEN sale_rows.payment_method = 'transfer' THEN sale_rows.sale_total
        ELSE 0
      END AS transfer_total_component,
      CASE
        WHEN sale_rows.payment_method = 'credit'
          THEN GREATEST(sale_rows.sale_total - sale_rows.initial_payment_amount, 0)
        ELSE 0
      END AS credit_generated_component,
      0::NUMERIC AS credit_collected_component,
      CASE WHEN sale_rows.payment_method <> 'credit' THEN sale_rows.sale_total ELSE sale_rows.initial_payment_amount END AS net_sale_component,
      sale_rows.invoice_count,
      sale_rows.ticket_count,
      (sale_rows.sale_total - sale_rows.sale_total_cost) AS gross_profit_component,
      sale_rows.sale_total AS gross_sales_component,
      sale_rows.timbres_usados,
      sale_rows.timbres_restantes
    FROM sale_rows
    UNION ALL
    SELECT
      payment_rows.cut_date,
      payment_rows.sale_user_id,
      payment_rows.cashier_name,
      CASE WHEN payment_rows.payment_method = 'cash' THEN payment_rows.payment_amount ELSE 0 END AS cash_real_component,
      CASE WHEN payment_rows.payment_method = 'cash' THEN payment_rows.payment_amount ELSE 0 END AS cash_total_component,
      CASE WHEN payment_rows.payment_method = 'card' THEN payment_rows.payment_amount ELSE 0 END AS card_total_component,
      CASE WHEN payment_rows.payment_method = 'transfer' THEN payment_rows.payment_amount ELSE 0 END AS transfer_total_component,
      0::NUMERIC AS credit_generated_component,
      payment_rows.payment_amount AS credit_collected_component,
      0::NUMERIC AS net_sale_component,
      0::INTEGER AS invoice_count,
      0::INTEGER AS ticket_count,
      0::NUMERIC AS gross_profit_component,
      0::NUMERIC AS gross_sales_component,
      0::INTEGER AS timbres_usados,
      NULL::NUMERIC AS timbres_restantes
    FROM payment_rows
  ),
  credit_generated AS (
    SELECT
      sale_rows.cut_date,
      sale_rows.sale_user_id,
      sale_rows.cashier_name,
      GREATEST(sale_rows.sale_total - sale_rows.initial_payment_amount, 0) AS credit_generated_component
    FROM sale_rows
    WHERE sale_rows.payment_method = 'credit'
  ),
  credit_collected AS (
    SELECT
      payment_rows.cut_date,
      payment_rows.sale_user_id,
      payment_rows.cashier_name,
      payment_rows.payment_amount AS credit_collected_component
    FROM payment_rows
  ),
  cashflow_rows AS (
    SELECT
      cashflow.cut_date,
      cashflow.sale_user_id,
      cashflow.cashier_name,
      cashflow.cash_real_component,
      cashflow.cash_total_component,
      cashflow.card_total_component,
      cashflow.transfer_total_component,
      0::NUMERIC AS credit_generated_component,
      0::NUMERIC AS credit_collected_component,
      cashflow.net_sale_component,
      cashflow.invoice_count,
      cashflow.ticket_count,
      cashflow.gross_profit_component,
      cashflow.gross_sales_component,
      0::NUMERIC AS inventory_restock_component,
      0::NUMERIC AS expense_component,
      cashflow.timbres_usados,
      cashflow.timbres_restantes
    FROM cashflow
    UNION ALL
    SELECT
      credit_generated.cut_date,
      credit_generated.sale_user_id,
      credit_generated.cashier_name,
      0::NUMERIC AS cash_real_component,
      0::NUMERIC AS cash_total_component,
      0::NUMERIC AS card_total_component,
      0::NUMERIC AS transfer_total_component,
      credit_generated.credit_generated_component,
      0::NUMERIC AS credit_collected_component,
      0::NUMERIC AS net_sale_component,
      0::INTEGER AS invoice_count,
      0::INTEGER AS ticket_count,
      0::NUMERIC AS gross_profit_component,
      0::NUMERIC AS gross_sales_component,
      0::NUMERIC AS inventory_restock_component,
      0::NUMERIC AS expense_component,
      0::INTEGER AS timbres_usados,
      NULL::NUMERIC AS timbres_restantes
    FROM credit_generated
    UNION ALL
    SELECT
      credit_collected.cut_date,
      credit_collected.sale_user_id,
      credit_collected.cashier_name,
      0::NUMERIC AS cash_real_component,
      0::NUMERIC AS cash_total_component,
      0::NUMERIC AS card_total_component,
      0::NUMERIC AS transfer_total_component,
      0::NUMERIC AS credit_generated_component,
      credit_collected.credit_collected_component,
      0::NUMERIC AS net_sale_component,
      0::INTEGER AS invoice_count,
      0::INTEGER AS ticket_count,
      0::NUMERIC AS gross_profit_component,
      0::NUMERIC AS gross_sales_component,
      0::NUMERIC AS inventory_restock_component,
      0::NUMERIC AS expense_component,
      0::INTEGER AS timbres_usados,
      NULL::NUMERIC AS timbres_restantes
    FROM credit_collected
    UNION ALL
    SELECT
      restock_rows.cut_date,
      NULL::INTEGER AS sale_user_id,
      NULL::text AS cashier_name,
      0::NUMERIC AS cash_real_component,
      0::NUMERIC AS cash_total_component,
      0::NUMERIC AS card_total_component,
      0::NUMERIC AS transfer_total_component,
      0::NUMERIC AS credit_generated_component,
      0::NUMERIC AS credit_collected_component,
      0::NUMERIC AS net_sale_component,
      0::INTEGER AS invoice_count,
      0::INTEGER AS ticket_count,
      0::NUMERIC AS gross_profit_component,
      0::NUMERIC AS gross_sales_component,
      restock_rows.inventory_restock_component,
      0::NUMERIC AS expense_component,
      0::INTEGER AS timbres_usados,
      NULL::NUMERIC AS timbres_restantes
    FROM restock_rows
    UNION ALL
    SELECT
      return_rows.cut_date,
      return_rows.sale_user_id,
      return_rows.cashier_name,
      CASE WHEN return_rows.payment_method = 'cash' THEN return_rows.net_amount ELSE 0 END AS cash_real_component,
      CASE WHEN return_rows.payment_method = 'cash' THEN return_rows.net_amount ELSE 0 END AS cash_total_component,
      CASE WHEN return_rows.payment_method = 'card' THEN return_rows.net_amount ELSE 0 END AS card_total_component,
      CASE WHEN return_rows.payment_method = 'transfer' THEN return_rows.net_amount ELSE 0 END AS transfer_total_component,
      0::NUMERIC AS credit_generated_component,
      0::NUMERIC AS credit_collected_component,
      return_rows.net_amount AS net_sale_component,
      0::INTEGER AS invoice_count,
      0::INTEGER AS ticket_count,
      (return_rows.net_amount + return_rows.recovered_cost) AS gross_profit_component,
      return_rows.net_amount AS gross_sales_component,
      0::NUMERIC AS inventory_restock_component,
      0::NUMERIC AS expense_component,
      0::INTEGER AS timbres_usados,
      NULL::NUMERIC AS timbres_restantes
    FROM return_rows
    UNION ALL
    SELECT
      expense_rows.cut_date,
      NULL::INTEGER AS sale_user_id,
      NULL::text AS cashier_name,
      0::NUMERIC AS cash_real_component,
      0::NUMERIC AS cash_total_component,
      0::NUMERIC AS card_total_component,
      0::NUMERIC AS transfer_total_component,
      0::NUMERIC AS credit_generated_component,
      0::NUMERIC AS credit_collected_component,
      0::NUMERIC AS net_sale_component,
      0::INTEGER AS invoice_count,
      0::INTEGER AS ticket_count,
      0::NUMERIC AS gross_profit_component,
      0::NUMERIC AS gross_sales_component,
      0::NUMERIC AS inventory_restock_component,
      expense_rows.expense_component,
      0::INTEGER AS timbres_usados,
      NULL::NUMERIC AS timbres_restantes
    FROM expense_rows
  )
`;

function buildCutFilters(filters = {}, startingIndex = 2) {
  const conditions = [];
  const values = [];
  const add = (sql, value) => {
    if (value === undefined || value === null || value === "") return;
    values.push(value);
    conditions.push(sql.replace("?", `$${startingIndex + values.length - 1}`));
  };

  add("cut_date = ?::date", normalizeBusinessDate(filters.date, null));
  add("cut_date >= ?::date", normalizeBusinessDate(filters.date_from, null));
  add("cut_date <= ?::date", normalizeBusinessDate(filters.date_to, null));

  const monthRange = normalizeMonthRange(filters.month);
  if (monthRange) {
    add("cut_date >= ?::date", monthRange.start);
    add("cut_date <= ?::date", monthRange.end);
  }

  if (filters.user_id) {
    const parsedUserId = Number(filters.user_id);
    if (Number.isInteger(parsedUserId) && parsedUserId > 0) {
      add("sale_user_id = ?", parsedUserId);
    }
  }

  return { whereClause: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", values };
}

function emptyCutRow(cutDate = getLocalIsoDate()) {
  return {
    cut_date: cutDate,
    total_day: 0,
    cash_real: 0,
    cash_total: 0,
    card_total: 0,
    credit_total: 0,
    credit_generated: 0,
    credit_collected: 0,
    transfer_total: 0,
    invoice_count: 0,
    ticket_count: 0,
    gross_profit: 0,
    gross_margin: 0,
    inventory_restock_total: 0,
    timbres_usados: 0,
    timbres_restantes: 0,
    cashier_names: ""
  };
}

async function listRealizedDailyCuts(filters = {}, actor) {
  const businessId = requireActorBusinessId(actor);
  const { whereClause, values } = buildCutFilters(filters, 2);
  const { rows } = await pool.query(
    `${CUT_METRICS_CTE_SQL}
     SELECT
       cut_date,
       COALESCE(SUM(net_sale_component), 0) + COALESCE(SUM(credit_collected_component), 0) AS total_day,
       (COALESCE(SUM(cash_real_component), 0) - COALESCE(SUM(expense_component), 0)) AS cash_real,
       COALESCE(SUM(cash_total_component), 0) AS cash_total,
       COALESCE(SUM(card_total_component), 0) AS card_total,
       COALESCE(SUM(credit_generated_component), 0) AS credit_total,
       COALESCE(SUM(credit_generated_component), 0) AS credit_generated,
       COALESCE(SUM(credit_collected_component), 0) AS credit_collected,
       COALESCE(SUM(transfer_total_component), 0) AS transfer_total,
       COALESCE(SUM(invoice_count), 0) AS invoice_count,
       COALESCE(SUM(ticket_count), 0) AS ticket_count,
       COALESCE(SUM(gross_profit_component), 0) AS gross_profit,
       CASE WHEN COALESCE(SUM(gross_sales_component), 0) = 0 THEN 0 ELSE (COALESCE(SUM(gross_profit_component), 0) / SUM(gross_sales_component)) * 100 END AS gross_margin,
       COALESCE(SUM(inventory_restock_component), 0) AS inventory_restock_total,
       COALESCE(SUM(timbres_usados), 0) AS timbres_usados,
       COALESCE(MAX(timbres_restantes), 0) AS timbres_restantes,
       COALESCE(STRING_AGG(DISTINCT cashier_name, ', '), '') AS cashier_names
     FROM cashflow_rows
     ${whereClause}
     GROUP BY cut_date
     ORDER BY cut_date DESC`,
    [businessId, ...values]
  );
  return rows.map(mapCutRow);
}

function mapCutRow(row) {
  if (!row) return null;
  return {
    ...row,
    cut_date: row.cut_date ? normalizeBusinessDate(row.cut_date, row.cut_date) : row.cut_date,
    total_day: Number(row.total_day || 0),
    cash_real: Number(row.cash_real || 0),
    cash_total: Number(row.cash_total || 0),
    card_total: Number(row.card_total || 0),
    credit_total: Number(row.credit_total || 0),
    credit_generated: Number(row.credit_generated || row.credit_total || 0),
    credit_collected: Number(row.credit_collected || 0),
    transfer_total: Number(row.transfer_total || 0),
    invoice_count: Number(row.invoice_count || 0),
    ticket_count: Number(row.ticket_count || 0),
    gross_profit: Number(row.gross_profit || 0),
    gross_margin: Number(row.gross_margin || 0),
    inventory_restock_total: Number(row.inventory_restock_total || 0),
    timbres_usados: Number(row.timbres_usados || 0),
    timbres_restantes: Number(row.timbres_restantes || 0)
  };
}

async function recomputeDailyCut(date = getLocalIsoDate(), actor) {
  const businessId = requireActorBusinessId(actor);
  const cutDate = normalizeBusinessDate(date, getLocalIsoDate());
  const dailyRows = await listRealizedDailyCuts({ date: cutDate }, actor);
  const current = dailyRows[0] || emptyCutRow(cutDate);
  const { rows: upserted } = await pool.query(
    `INSERT INTO daily_cuts (cut_date, business_id, total_day, cash_total, card_total, credit_total, transfer_total, invoice_count, ticket_count, gross_profit, gross_margin, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
     ON CONFLICT (business_id, cut_date)
     DO UPDATE SET
       total_day = EXCLUDED.total_day,
       cash_total = EXCLUDED.cash_total,
       card_total = EXCLUDED.card_total,
       credit_total = EXCLUDED.credit_total,
       transfer_total = EXCLUDED.transfer_total,
       invoice_count = EXCLUDED.invoice_count,
       ticket_count = EXCLUDED.ticket_count,
       gross_profit = EXCLUDED.gross_profit,
       gross_margin = EXCLUDED.gross_margin,
       updated_at = NOW()
     RETURNING *`,
    [cutDate, businessId, current.total_day, current.cash_total, current.card_total, current.credit_total, current.transfer_total, current.invoice_count, current.ticket_count, current.gross_profit, current.gross_margin]
  );
  return upserted[0];
}

async function listDailyCuts(filters = {}, actor) {
  return listRealizedDailyCuts(filters, actor);
}

// Opening float of cutDate (CDMX day): the first session opened that day per branch
// (NULL branch is its own group), summed across branches. Reopening the register the
// same day reuses the same money, so later sessions are ignored. 0 without sessions.
async function getOpeningCash(businessId, cutDate) {
  try {
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(opening_amount), 0) AS opening_cash
       FROM (
         SELECT DISTINCT ON (branch_id) opening_amount
         FROM cash_register_sessions
         WHERE business_id = $1
           AND (opened_at AT TIME ZONE 'America/Mexico_City')::date = $2::date
         ORDER BY branch_id, opened_at ASC, id ASC
       ) first_sessions`,
      [businessId, cutDate]
    );
    return Number(rows[0]?.opening_cash || 0);
  } catch (error) {
    if (isSchemaError(error)) return 0;
    throw error;
  }
}

async function getTodayDailyCut(actor) {
  const today = getLocalIsoDate();
  await recomputeDailyCut(today, actor);
  const rows = await listDailyCuts({ date: today }, actor);
  const openingCash = await getOpeningCash(requireActorBusinessId(actor), today);
  const cut = rows[0] || {
    cut_date: today,
    total_day: 0,
    cash_real: 0,
    cash_total: 0,
    card_total: 0,
    credit_total: 0,
    credit_generated: 0,
    credit_collected: 0,
    transfer_total: 0,
    invoice_count: 0,
    ticket_count: 0,
    gross_profit: 0,
    gross_margin: 0,
    inventory_restock_total: 0,
    timbres_usados: 0,
    timbres_restantes: 0,
    cashier_names: ""
  };
  return { ...cut, opening_cash: openingCash };
}

async function getHourlySales(date, actor) {
  const businessId = requireActorBusinessId(actor);
  const cutDate = normalizeBusinessDate(date, getLocalIsoDate());
  const { rows } = await pool.query(
    `SELECT
       EXTRACT(HOUR FROM sales.sale_time)::int AS hour,
       COALESCE(SUM(GREATEST(COALESCE(sales.total, 0), 0)), 0) AS total
     FROM sales
     WHERE sales.business_id = $1
       AND sales.sale_date::date = $2::date
       AND ${VALID_SALE_STATUS_SQL}
     GROUP BY EXTRACT(HOUR FROM sales.sale_time)`,
    [businessId, cutDate]
  );
  const totalsByHour = new Map(rows.map((row) => [Number(row.hour), Number(row.total)]));
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    total: totalsByHour.get(hour) || 0
  }));
}

async function listMonthlyCuts(filters = {}, actor) {
  const businessId = requireActorBusinessId(actor);
  const { whereClause, values } = buildCutFilters(filters, 2);
  const { rows } = await pool.query(
    `${CUT_METRICS_CTE_SQL}
     SELECT
       TO_CHAR(DATE_TRUNC('month', cut_date::timestamp), 'YYYY-MM') AS month,
       MIN(cut_date) AS start_date,
       MAX(cut_date) AS end_date,
       COALESCE(SUM(net_sale_component), 0) + COALESCE(SUM(credit_collected_component), 0) AS total_day,
       (COALESCE(SUM(cash_real_component), 0) - COALESCE(SUM(expense_component), 0)) AS cash_real,
       COALESCE(SUM(cash_total_component), 0) AS cash_total,
       COALESCE(SUM(card_total_component), 0) AS card_total,
       COALESCE(SUM(credit_generated_component), 0) AS credit_total,
       COALESCE(SUM(credit_generated_component), 0) AS credit_generated,
       COALESCE(SUM(credit_collected_component), 0) AS credit_collected,
       COALESCE(SUM(transfer_total_component), 0) AS transfer_total,
       COALESCE(SUM(invoice_count), 0) AS invoice_count,
       COALESCE(SUM(ticket_count), 0) AS ticket_count,
       COALESCE(SUM(gross_profit_component), 0) AS gross_profit,
       CASE WHEN COALESCE(SUM(gross_sales_component), 0) = 0 THEN 0 ELSE (COALESCE(SUM(gross_profit_component), 0) / SUM(gross_sales_component)) * 100 END AS gross_margin,
       COALESCE(SUM(inventory_restock_component), 0) AS inventory_restock_total,
       COALESCE(SUM(timbres_usados), 0) AS timbres_usados,
       COALESCE(MAX(timbres_restantes), 0) AS timbres_restantes
     FROM cashflow_rows
     ${whereClause}
     GROUP BY DATE_TRUNC('month', cut_date::timestamp)
     ORDER BY DATE_TRUNC('month', cut_date::timestamp) DESC`,
    [businessId, ...values]
  );
  return rows.map(mapCutRow);
}

async function buildWorkbook(period, filters = {}, actor) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet(period === "monthly" ? "Cortes mensuales" : "Cortes diarios");
  const rows = period === "monthly" ? await listMonthlyCuts(filters, actor) : await listDailyCuts(filters, actor);
  worksheet.columns = [
    { header: period === "monthly" ? "Mes" : "Fecha", key: "label", width: 18 },
    { header: "Efectivo neto (sin fondo)", key: "cash_real", width: 22 },
    { header: "Ingresos (todos los métodos)", key: "total_day", width: 24 },
    { header: "Efectivo", key: "cash_total", width: 16 },
    { header: "Tarjeta", key: "card_total", width: 16 },
    { header: "Credito generado", key: "credit_generated", width: 18 },
    { header: "Cobranza", key: "credit_collected", width: 16 },
    { header: "Credito", key: "credit_total", width: 16 },
    { header: "Transferencia", key: "transfer_total", width: 16 },
    { header: "Facturas", key: "invoice_count", width: 12 },
    { header: "Tickets", key: "ticket_count", width: 12 },
    { header: "Dinero en productos", key: "inventory_restock_total", width: 20 },
    { header: "Timbres usados", key: "timbres_usados", width: 16 },
    { header: "Timbres restantes", key: "timbres_restantes", width: 18 },
    { header: "Ganancia", key: "gross_profit", width: 16 },
    { header: "Margen %", key: "gross_margin", width: 12 }
  ];
  rows.forEach((row) => worksheet.addRow({ label: period === "monthly" ? row.month : row.cut_date, ...row }));
  worksheet.getRow(1).font = { bold: true };
  return workbook;
}

async function exportDailyCutsExcel(period = "daily", filters = {}, actor) {
  const workbook = await buildWorkbook(period, filters, actor);
  const buffer = await workbook.xlsx.writeBuffer();
  const suffix = period === "monthly" ? "mensual" : "diario";
  return { buffer, filename: `corte-${suffix}-${getLocalIsoDate()}.xlsx` };
}

async function listManualCuts(filters = {}, actor) {
  const actorRole = normalizeRole(actor?.role);
  if (!["superusuario", "admin"].includes(actorRole || "")) {
    throw new ApiError(403, "Forbidden");
  }
  const businessId = requireActorBusinessId(actor);
  const params = [businessId];
  const conditions = ["business_id = $1"];
  const filterDate = normalizeBusinessDate(filters.date, null);
  if (filterDate) {
    params.push(filterDate);
    conditions.push(`cut_date = $${params.length}`);
  }

  let rows;
  try {
    ({ rows } = await pool.query(
      `SELECT id, business_id, cut_date, cut_type, notes, performed_by_user_id, performed_by_name_snapshot, created_at, updated_at
       FROM manual_cuts
       WHERE ${conditions.join(" AND ")}
       ORDER BY cut_date DESC, created_at DESC, id DESC`,
      params
    ));
  } catch (error) {
    if (isSchemaError(error)) {
      console.error("[MANUAL-CUT] Schema error while listing manual cuts", error);
      throw new ApiError(503, "Feature schema is not ready");
    }
    throw error;
  }
  return rows.map((row) => ({
    ...row,
    id: Number(row.id),
    business_id: Number(row.business_id),
    cut_date: normalizeBusinessDate(row.cut_date, row.cut_date),
    performed_by_user_id: row.performed_by_user_id ? Number(row.performed_by_user_id) : null
  }));
}

// Same roles as POST /daily-cuts/manual (superadmin/cashier normalize to these).
const MANUAL_CUT_ROLES = ["superusuario", "admin", "gerente", "cajero"];

function canCreateManualCut(role) {
  return MANUAL_CUT_ROLES.includes(normalizeRole(role) || "");
}

async function createManualCut(payload = {}, actor) {
  const actorRole = normalizeRole(actor?.role);
  if (!canCreateManualCut(actorRole)) {
    throw new ApiError(403, "Forbidden");
  }
  const businessId = requireActorBusinessId(actor);
  const cutDate = normalizeBusinessDate(payload.cut_date, getLocalIsoDate());
  const notes = String(payload.notes || "").trim();
  const performedByNameSnapshot = String(actor.full_name || "").trim() || `Usuario #${actor.id}`;
  const cashCount = payload.cash_count != null ? payload.cash_count : null;
  const cashCountedTotal = payload.cash_counted_total != null ? Number(payload.cash_counted_total) : null;
  const cashDifference = payload.cash_difference != null ? Number(payload.cash_difference) : null;
  console.info("[MANUAL-CUT] Creating manual cut", { businessId, actorId: actor.id, cutDate });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO manual_cuts (
        business_id, cut_date, cut_type, notes, performed_by_user_id, performed_by_name_snapshot,
        cash_count, cash_counted_total, cash_difference
       )
       VALUES ($1, $2, 'manual', $3, $4, $5, $6, $7, $8)
       RETURNING id, business_id, cut_date, cut_type, notes, performed_by_user_id, performed_by_name_snapshot,
                 cash_count, cash_counted_total, cash_difference, created_at, updated_at`,
      [businessId, cutDate, notes, actor.id, performedByNameSnapshot, cashCount, cashCountedTotal, cashDifference]
    );

    await saveAuditLog({
      business_id: businessId,
      usuario_id: actor.id,
      modulo: "daily_cuts",
      accion: "create_manual_cut",
      entidad_tipo: "manual_cut",
      entidad_id: rows[0].id,
      detalle_anterior: {},
      detalle_nuevo: {
        cut_date: rows[0].cut_date,
        cut_type: rows[0].cut_type,
        notes: rows[0].notes,
        performed_by_user_id: rows[0].performed_by_user_id,
        performed_by_name_snapshot: rows[0].performed_by_name_snapshot,
        cash_counted_total: rows[0].cash_counted_total,
        cash_difference: rows[0].cash_difference
      },
      motivo: notes,
      metadata: {
        actor_role: actorRole
      }
    }, { client });

    await client.query("COMMIT");

    return {
      ...rows[0],
      id: Number(rows[0].id),
      business_id: Number(rows[0].business_id),
      cut_date: normalizeBusinessDate(rows[0].cut_date, rows[0].cut_date),
      performed_by_user_id: rows[0].performed_by_user_id ? Number(rows[0].performed_by_user_id) : null,
      cash_count: rows[0].cash_count ?? null,
      cash_counted_total: rows[0].cash_counted_total != null ? Number(rows[0].cash_counted_total) : null,
      cash_difference: rows[0].cash_difference != null ? Number(rows[0].cash_difference) : null
    };
  } catch (error) {
    await client.query("ROLLBACK");
    if (isSchemaError(error)) {
      console.error("[MANUAL-CUT] Schema error while creating manual cut", error);
      throw new ApiError(503, "Feature schema is not ready");
    }
    throw error;
  } finally {
    client.release();
  }
}

const SESSION_OPEN_MESSAGE = "Ya existe una sesión de caja abierta para este negocio";
const SESSION_NOTES_MAX_LENGTH = 500;
const AUTO_CLOSE_NOTE = "Cerrada automáticamente al abrir una nueva caja";

function toBranchId(value) {
  return value ? Number(value) : null;
}

// Body of POST /daily-cuts/cash-register/close. Throws 400.
function parseCloseCashRegisterPayload(payload = {}) {
  const rawAmount = payload?.closing_amount;
  let closingAmount = null;
  if (rawAmount !== undefined && rawAmount !== null && rawAmount !== "") {
    closingAmount = typeof rawAmount === "number" || typeof rawAmount === "string" ? Number(rawAmount) : NaN;
    if (!Number.isFinite(closingAmount) || closingAmount < 0) {
      throw new ApiError(400, "closing_amount debe ser un número mayor o igual a 0");
    }
  }
  const rawNotes = payload?.notes;
  if (rawNotes !== undefined && rawNotes !== null && typeof rawNotes !== "string") {
    throw new ApiError(400, "notes debe ser texto");
  }
  const notes = String(rawNotes || "").trim().slice(0, SESSION_NOTES_MAX_LENGTH) || null;
  return { closingAmount, notes };
}

// The actor's visible open session. With a branch: that branch's session or
// a branchless one (sessions opened before the branch fix were saved with
// NULL). Without a branch: branchless only, as before.
async function findVisibleOpenSession(db, businessId, branchId) {
  const { rows } = branchId
    ? await db.query(
        `SELECT crs.id, crs.branch_id, crs.opening_amount, crs.opened_at, u.full_name AS opened_by_name
         FROM cash_register_sessions crs
         INNER JOIN users u ON u.id = crs.opened_by
         WHERE crs.business_id = $1 AND (crs.branch_id = $2 OR crs.branch_id IS NULL) AND crs.status = 'open'
         ORDER BY crs.opened_at DESC
         LIMIT 1`,
        [businessId, branchId]
      )
    : await db.query(
        `SELECT crs.id, crs.branch_id, crs.opening_amount, crs.opened_at, u.full_name AS opened_by_name
         FROM cash_register_sessions crs
         INNER JOIN users u ON u.id = crs.opened_by
         WHERE crs.business_id = $1 AND crs.branch_id IS NULL AND crs.status = 'open'
         ORDER BY crs.opened_at DESC
         LIMIT 1`,
        [businessId]
      );
  return rows[0] || null;
}

function sessionSummary(row) {
  return {
    session_id: Number(row.id),
    opening_amount: Number(row.opening_amount),
    opened_at: row.opened_at,
    opened_by_name: row.opened_by_name || ""
  };
}

function sessionOpenError(row) {
  return new ApiError(409, SESSION_OPEN_MESSAGE, row
    ? { reason: "session_open", session: { session_id: Number(row.id), opened_at: row.opened_at, opened_by_name: row.opened_by_name || "" } }
    : { reason: "session_open" });
}

// UPDATE ... WHERE status = 'open' locks the row and re-checks the status, so
// of two concurrent closes only one gets a row back (the other gets null).
async function closeSessionRow(client, session, businessId, actor, { closingAmount = null, note = null, autoClosed = false } = {}) {
  const { rows } = await client.query(
    `UPDATE cash_register_sessions
     SET status = 'closed',
         closed_at = NOW(),
         closed_by = $3,
         closing_amount = $4,
         notes = CASE
           WHEN $5::text IS NULL THEN notes
           WHEN COALESCE(notes, '') = '' THEN $5::text
           ELSE notes || E'\\n' || $5::text
         END
     WHERE id = $1 AND business_id = $2 AND status = 'open'
     RETURNING id, branch_id, opening_amount, closing_amount, opened_at, closed_at, notes`,
    [session.id, businessId, actor.id, closingAmount, note]
  );
  const closed = rows[0];
  if (!closed) return null;

  await saveAuditLog({
    business_id: businessId,
    usuario_id: actor.id,
    modulo: "daily_cuts",
    accion: "close_cash_register",
    entidad_tipo: "cash_register_session",
    entidad_id: closed.id,
    detalle_anterior: { status: "open", opened_at: session.opened_at, opening_amount: Number(session.opening_amount) },
    detalle_nuevo: {
      status: "closed",
      closed_at: closed.closed_at,
      closing_amount: closed.closing_amount === null ? null : Number(closed.closing_amount),
      notes: closed.notes
    },
    motivo: note || "",
    metadata: { actor_role: normalizeRole(actor?.role), auto_closed: autoClosed }
  }, { client });

  return closed;
}

async function openCashRegister(payload = {}, actor) {
  const businessId = requireActorBusinessId(actor);
  const openingAmount = Number(payload.opening_amount ?? 0);
  const branchId = toBranchId(payload.branch_id) ?? toBranchId(actor.branch_id);
  const notes = String(payload.notes || "").trim() || null;
  const closePrevious = payload.close_previous === true;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await findVisibleOpenSession(client, businessId, branchId);
    if (existing) {
      if (!closePrevious) throw sessionOpenError(existing);
      // Closed concurrently (null): fine, the INSERT below decides.
      await closeSessionRow(client, existing, businessId, actor, { note: AUTO_CLOSE_NOTE, autoClosed: true });
    }

    const { rows } = await client.query(
      `INSERT INTO cash_register_sessions
         (business_id, branch_id, opened_by, opening_amount, notes, status)
       VALUES ($1, $2, $3, $4, $5, 'open')
       RETURNING id, opening_amount, opened_at`,
      [businessId, branchId, actor.id, openingAmount, notes]
    );
    await client.query("COMMIT");

    return {
      session_id: Number(rows[0].id),
      opening_amount: Number(rows[0].opening_amount),
      opened_at: rows[0].opened_at
    };
  } catch (error) {
    await client.query("ROLLBACK");
    // Two opens racing: a partial unique index decides; same 409 as the check.
    if (error?.code === "23505" && /cash_register/.test(String(error.constraint || error.message))) {
      throw sessionOpenError(await findVisibleOpenSession(pool, businessId, branchId).catch(() => null));
    }
    throw error;
  } finally {
    client.release();
  }
}

async function closeCashRegister(payload = {}, actor) {
  const { closingAmount, notes } = parseCloseCashRegisterPayload(payload);
  const businessId = requireActorBusinessId(actor);
  const branchId = toBranchId(actor.branch_id);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const session = await findVisibleOpenSession(client, businessId, branchId);
    if (!session) throw new ApiError(404, "No hay una caja abierta para cerrar");

    const closed = await closeSessionRow(client, session, businessId, actor, { closingAmount, note: notes });
    if (!closed) throw new ApiError(409, "La caja ya fue cerrada por otra persona", { reason: "already_closed", session_id: Number(session.id) });

    await client.query("COMMIT");
    return {
      session_id: Number(closed.id),
      status: "closed",
      opening_amount: Number(closed.opening_amount),
      closing_amount: closed.closing_amount === null ? null : Number(closed.closing_amount),
      opened_at: closed.opened_at,
      closed_at: closed.closed_at,
      notes: closed.notes || null
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getCurrentSession(actor) {
  const businessId = requireActorBusinessId(actor);
  const session = await findVisibleOpenSession(pool, businessId, toBranchId(actor.branch_id));
  return session ? sessionSummary(session) : null;
}

const HISTORY_DEFAULT_LIMIT = 30;
const HISTORY_MAX_LIMIT = 100;

// limit 1..100 (default 30), offset >= 0 (default 0). Bad values fall back to defaults.
function parseHistoryPaging(query = {}) {
  const limit = Number.parseInt(query?.limit, 10);
  const offset = Number.parseInt(query?.offset, 10);
  return {
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, HISTORY_MAX_LIMIT) : HISTORY_DEFAULT_LIMIT,
    offset: Number.isFinite(offset) && offset > 0 ? offset : 0
  };
}

// Cajero only sees the sessions it opened; superusuario, admin and gerente see the whole scope.
function historyOnlyOwnSessions(role) {
  return normalizeRole(role) === "cajero";
}

const toIso = (value) => (value ? new Date(value).toISOString() : null);

async function listCashRegisterSessions(query = {}, actor) {
  const businessId = requireActorBusinessId(actor);
  const { limit, offset } = parseHistoryPaging(query);
  const branchId = toBranchId(actor.branch_id);

  const conditions = ["crs.business_id = $1"];
  const values = [businessId];
  const add = (sql, value) => {
    values.push(value);
    conditions.push(sql.replace("?", `$${values.length}`));
  };
  if (branchId) add("(crs.branch_id = ? OR crs.branch_id IS NULL)", branchId);
  if (historyOnlyOwnSessions(actor.role)) add("crs.opened_by = ?", actor.id);
  // from/to are CDMX calendar days: [from 00:00, to + 1 day 00:00) in America/Mexico_City.
  if (query.from) add("crs.opened_at >= (?::date)::timestamp AT TIME ZONE 'America/Mexico_City'", query.from);
  if (query.to) add("crs.opened_at < ((?::date) + 1)::timestamp AT TIME ZONE 'America/Mexico_City'", query.to);
  values.push(limit + 1, offset);

  const { rows } = await pool.query(
    `SELECT crs.id, crs.status, crs.branch_id, crs.opening_amount, crs.closing_amount,
            crs.opened_at, crs.closed_at, crs.notes,
            opener.full_name AS opened_by_name,
            closer.full_name AS closed_by_name,
            FLOOR(EXTRACT(EPOCH FROM (COALESCE(crs.closed_at, NOW()) - crs.opened_at)) / 60)::int AS duration_minutes,
            (crs.status = 'open' AND crs.opened_at < NOW() - INTERVAL '24 hours') AS is_stale
     FROM cash_register_sessions crs
     LEFT JOIN users opener ON opener.id = crs.opened_by
     LEFT JOIN users closer ON closer.id = crs.closed_by
     WHERE ${conditions.join(" AND ")}
     ORDER BY crs.opened_at DESC, crs.id DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  return {
    items: rows.slice(0, limit).map((row) => ({
      session_id: Number(row.id),
      status: row.status,
      branch_id: row.branch_id === null ? null : Number(row.branch_id),
      opening_amount: Number(row.opening_amount),
      closing_amount: row.closing_amount === null ? null : Number(row.closing_amount),
      opened_at: toIso(row.opened_at),
      closed_at: toIso(row.closed_at),
      opened_by_name: row.opened_by_name || "",
      closed_by_name: row.closed_by_name || null,
      notes: row.notes || null,
      duration_minutes: Number(row.duration_minutes),
      is_stale: row.is_stale === true
    })),
    limit,
    offset,
    has_more: rows.length > limit
  };
}

module.exports = {
  recomputeDailyCut,
  listDailyCuts,
  getTodayDailyCut,
  getHourlySales,
  exportDailyCutsExcel,
  listManualCuts,
  createManualCut,
  openCashRegister,
  closeCashRegister,
  getCurrentSession,
  listCashRegisterSessions,
  canCreateManualCut,
  parseCloseCashRegisterPayload,
  parseHistoryPaging,
  historyOnlyOwnSessions
};
