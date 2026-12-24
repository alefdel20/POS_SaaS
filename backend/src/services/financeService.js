const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const { saveAuditLog } = require("./auditLogService");
const { requireActorBusinessId } = require("../utils/tenant");
const { getMexicoCityDate } = require("../utils/timezone");
const { normalizeFrequency } = require("../utils/fixedExpenseFrequency");
const { normalizeBusinessDate } = require("../utils/businessDate");
const { ensureAutomaticReminders } = require("./reminderService");

const VALID_SALE_STATUS_SQL = "COALESCE(status, 'completed') <> 'cancelled'";
const INVENTORY_RESTOCK_MOVEMENT_TYPE = "inventory_restock";

function mapExpense(expense) {
  return expense ? {
    ...expense,
    amount: Number(expense.amount || 0),
    date: normalizeBusinessDate(expense.date, expense.date),
    is_voided: Boolean(expense.is_voided),
    movement_type: expense.movement_type || "general_expense",
    metadata: expense.metadata || {}
  } : null;
}
function mapOwnerLoan(loan) {
  return loan ? {
    ...loan,
    amount: Number(loan.amount || 0),
    balance: Number(loan.balance || 0),
    date: normalizeBusinessDate(loan.date, loan.date),
    is_voided: Boolean(loan.is_voided)
  } : null;
}
function mapFixedExpense(fixedExpense) {
  return fixedExpense
    ? {
      ...fixedExpense,
      default_amount: Number(fixedExpense.default_amount || 0),
      is_active: Boolean(fixedExpense.is_active),
      frequency: normalizeFrequency(fixedExpense.frequency),
      base_date: normalizeBusinessDate(fixedExpense.base_date, null)
    }
    : null;
}

async function syncFinancialMovementReminder({ type, row, actor, client }) {
  const businessId = requireActorBusinessId(actor);
  if (type === "expenses") {
    await client.query(
      `DELETE FROM reminders
       WHERE business_id = $1
         AND source_key = $2`,
      [businessId, `finance:expense:${businessId}:${row.id}`]
    );
    return null;
  }
  if (type === "owner_loans") {
    await client.query(
      `DELETE FROM reminders
       WHERE business_id = $1
         AND source_key = $2`,
      [businessId, `finance:owner-loan:${businessId}:${row.id}`]
    );
    return null;
  }
  if (type === "fixed_expenses") {
    await client.query(
      `DELETE FROM reminders
       WHERE business_id = $1
         AND source_key LIKE $2`,
      [businessId, `finance:fixed-expense:${businessId}:${row.id}:%`]
    );
    await client.query(
      `DELETE FROM reminders
       WHERE business_id = $1
         AND source_key LIKE $2`,
      [businessId, `auto:fixed-expense:${businessId}:${row.id}:%`]
    );
    return null;
  }
  return null;
}

async function listExpenses(actor, branchId = null) {
  const businessId = requireActorBusinessId(actor);
  const hasBranch = branchId != null;
  const { rows } = await pool.query(
    `SELECT id, concept, category, amount, date, notes, payment_method, fixed_expense_id, is_voided, void_reason, movement_type, metadata, created_at, updated_at
     FROM expenses
     WHERE business_id = $1${hasBranch ? " AND (branch_id = $2 OR branch_id IS NULL)" : ""}
     ORDER BY date DESC, id DESC`,
    hasBranch ? [businessId, branchId] : [businessId]
  );
  return rows.map(mapExpense);
}

async function createExpense(payload, actor, branchId = null) {
  const businessId = requireActorBusinessId(actor);
  const expenseDate = normalizeBusinessDate(payload.date, getMexicoCityDate());
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO expenses (business_id, concept, category, amount, date, notes, payment_method, fixed_expense_id, updated_by, branch_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [businessId, payload.concept, payload.category || "General", payload.amount, expenseDate, payload.notes || "", payload.payment_method || "cash", payload.fixed_expense_id || null, actor.id, branchId]
    );
    await syncFinancialMovementReminder({ type: "expenses", row: rows[0], actor, client });
    await saveAuditLog({ business_id: businessId, usuario_id: actor.id, modulo: "finances", accion: "create_expense", entidad_tipo: "expense", entidad_id: rows[0].id, detalle_nuevo: { entity: "expense", entity_id: rows[0].id, snapshot: mapExpense(rows[0]), version: 1 }, motivo: payload.notes || "", metadata: {} }, { client });
    await client.query("COMMIT");
    return mapExpense(rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function updateExpense(id, payload, actor) {
  const businessId = requireActorBusinessId(actor);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: currentRows } = await client.query("SELECT * FROM expenses WHERE id = $1 AND business_id = $2", [id, businessId]);
    const current = currentRows[0];
    if (!current) throw new ApiError(404, "Expense not found");
    if (current.is_voided) throw new ApiError(409, "Void expense cannot be edited");
    if ((current.movement_type || "general_expense") === INVENTORY_RESTOCK_MOVEMENT_TYPE) {
      throw new ApiError(409, "Inventory restock expense cannot be edited manually");
    }
    const nextDate = payload.date !== undefined
      ? normalizeBusinessDate(payload.date, normalizeBusinessDate(current.date, getMexicoCityDate()))
      : normalizeBusinessDate(current.date, getMexicoCityDate());
    const { rows } = await client.query(
      `UPDATE expenses
       SET concept = $1, category = $2, amount = $3, date = $4, notes = $5, payment_method = $6,
           fixed_expense_id = $7, updated_at = NOW(), updated_by = $8
       WHERE id = $9 AND business_id = $10
       RETURNING *`,
      [payload.concept ?? current.concept, payload.category ?? current.category, payload.amount ?? current.amount, nextDate, payload.notes ?? current.notes, payload.payment_method ?? current.payment_method, payload.fixed_expense_id !== undefined ? payload.fixed_expense_id : current.fixed_expense_id, actor.id, id, businessId]
    );
    await syncFinancialMovementReminder({ type: "expenses", row: rows[0], actor, client });
    await saveAuditLog({ business_id: businessId, usuario_id: actor.id, modulo: "finances", accion: "update_expense", entidad_tipo: "expense", entidad_id: id, detalle_anterior: { entity: "expense", entity_id: id, snapshot: mapExpense(current), version: 1 }, detalle_nuevo: { entity: "expense", entity_id: id, snapshot: mapExpense(rows[0]), version: 1 }, motivo: payload.reason || payload.notes || "", metadata: {} }, { client });
    await client.query("COMMIT");
    return mapExpense(rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function voidExpense(id, payload, actor) {
  const businessId = requireActorBusinessId(actor);
  const reason = payload.reason?.trim();
  if (!reason) throw new ApiError(400, "Void reason is required");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: currentRows } = await client.query("SELECT * FROM expenses WHERE id = $1 AND business_id = $2", [id, businessId]);
    const current = currentRows[0];
    if (!current) throw new ApiError(404, "Expense not found");
    if (current.is_voided) throw new ApiError(409, "Expense is already voided");
    if ((current.movement_type || "general_expense") === INVENTORY_RESTOCK_MOVEMENT_TYPE) {
      throw new ApiError(409, "Inventory restock expense cannot be voided manually");
    }
    const { rows } = await client.query(
      `UPDATE expenses
       SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2, updated_at = NOW(), updated_by = $1
       WHERE id = $3 AND business_id = $4
       RETURNING *`,
      [actor.id, reason, id, businessId]
    );
    await syncFinancialMovementReminder({ type: "expenses", row: rows[0], actor, client });
    await saveAuditLog({ business_id: businessId, usuario_id: actor.id, modulo: "finances", accion: "void_expense", entidad_tipo: "expense", entidad_id: id, detalle_anterior: { entity: "expense", entity_id: id, snapshot: mapExpense(current), version: 1 }, detalle_nuevo: { entity: "expense", entity_id: id, snapshot: mapExpense(rows[0]), version: 1 }, motivo: reason, metadata: {} }, { client });
    await client.query("COMMIT");
    return mapExpense(rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function listOwnerLoans(actor) {
  const businessId = requireActorBusinessId(actor);
  const { rows } = await pool.query(
    `SELECT id, amount, type, balance, date, notes, is_voided, void_reason, created_at, updated_at
     FROM owner_loans
     WHERE business_id = $1
     ORDER BY date DESC, id DESC`,
    [businessId]
  );
  return rows.map(mapOwnerLoan);
}

async function recalculateOwnerLoanBalances(client, businessId) {
  const { rows } = await client.query("SELECT * FROM owner_loans WHERE business_id = $1 ORDER BY date ASC, id ASC", [businessId]);
  let balance = 0;
  for (const row of rows) {
    if (!row.is_voided) balance = row.type === "entrada" ? balance + Number(row.amount) : Math.max(balance - Number(row.amount), 0);
    await client.query("UPDATE owner_loans SET balance = $1, updated_at = NOW() WHERE id = $2 AND business_id = $3", [balance, row.id, businessId]);
  }
}

async function createOwnerLoan(payload, actor) {
  const businessId = requireActorBusinessId(actor);
  const note = payload.notes?.trim();
  if (!note) throw new ApiError(400, "Loan note is required");
  const loanDate = normalizeBusinessDate(payload.date, getMexicoCityDate());
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: balanceRows } = await client.query("SELECT COALESCE(balance, 0) AS balance FROM owner_loans WHERE business_id = $1 ORDER BY id DESC LIMIT 1", [businessId]);
    const currentBalance = Number(balanceRows[0]?.balance || 0);
    const amount = Number(payload.amount || 0);
    const nextBalance = payload.type === "entrada" ? currentBalance + amount : Math.max(currentBalance - amount, 0);
    const { rows } = await client.query(
      `INSERT INTO owner_loans (business_id, amount, type, balance, date, notes, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [businessId, amount, payload.type, nextBalance, loanDate, note, actor.id]
    );
    await syncFinancialMovementReminder({ type: "owner_loans", row: rows[0], actor, client });
    await saveAuditLog({ business_id: businessId, usuario_id: actor.id, modulo: "finances", accion: "create_owner_loan", entidad_tipo: "owner_loan", entidad_id: rows[0].id, detalle_nuevo: { entity: "owner_loan", entity_id: rows[0].id, snapshot: mapOwnerLoan(rows[0]), version: 1 }, motivo: note, metadata: {} }, { client });
    await client.query("COMMIT");
    return mapOwnerLoan(rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function voidOwnerLoan(id, payload, actor) {
  const businessId = requireActorBusinessId(actor);
  const reason = payload.reason?.trim();
  if (!reason) throw new ApiError(400, "Void reason is required");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: currentRows } = await client.query("SELECT * FROM owner_loans WHERE id = $1 AND business_id = $2", [id, businessId]);
    const current = currentRows[0];
    if (!current) throw new ApiError(404, "Owner loan not found");
    if (current.is_voided) throw new ApiError(409, "Owner loan is already voided");
    await client.query(
      `UPDATE owner_loans
       SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2, updated_at = NOW(), updated_by = $1
       WHERE id = $3 AND business_id = $4`,
      [actor.id, reason, id, businessId]
    );
    await recalculateOwnerLoanBalances(client, businessId);
    const { rows: refreshedRows } = await client.query("SELECT * FROM owner_loans WHERE id = $1 AND business_id = $2", [id, businessId]);
    await syncFinancialMovementReminder({ type: "owner_loans", row: refreshedRows[0], actor, client });
    await saveAuditLog({ business_id: businessId, usuario_id: actor.id, modulo: "finances", accion: "void_owner_loan", entidad_tipo: "owner_loan", entidad_id: id, detalle_anterior: { entity: "owner_loan", entity_id: id, snapshot: mapOwnerLoan(current), version: 1 }, detalle_nuevo: { entity: "owner_loan", entity_id: id, snapshot: mapOwnerLoan(refreshedRows[0]), version: 1 }, motivo: reason, metadata: {} }, { client });
    await client.query("COMMIT");
    return mapOwnerLoan(refreshedRows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function listFixedExpenses(actor) {
  const businessId = requireActorBusinessId(actor);
  const { rows } = await pool.query("SELECT * FROM fixed_expenses WHERE business_id = $1 ORDER BY is_active DESC, name ASC", [businessId]);
  return rows.map(mapFixedExpense);
}

async function createFixedExpense(payload, actor, branchId = null) {
  const businessId = requireActorBusinessId(actor);
  const baseDate = normalizeBusinessDate(payload.base_date || payload.date, getMexicoCityDate());
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO fixed_expenses (business_id, name, category, default_amount, frequency, payment_method, due_day, base_date, notes, created_by, updated_by, branch_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11)
       RETURNING *`,
      [businessId, payload.name, payload.category || "General", payload.default_amount || 0, normalizeFrequency(payload.frequency), payload.payment_method || "cash", payload.due_day || null, baseDate, payload.notes || "", actor.id, branchId]
    );
    await syncFinancialMovementReminder({ type: "fixed_expenses", row: rows[0], actor, client });
    await saveAuditLog({ business_id: businessId, usuario_id: actor.id, modulo: "finances", accion: "create_fixed_expense", entidad_tipo: "fixed_expense", entidad_id: rows[0].id, detalle_nuevo: { entity: "fixed_expense", entity_id: rows[0].id, snapshot: mapFixedExpense(rows[0]), version: 1 }, motivo: payload.notes || "", metadata: {} }, { client });
    await client.query("COMMIT");
    await ensureAutomaticReminders(actor);
    return mapFixedExpense(rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function updateFixedExpense(id, payload, actor) {
  const businessId = requireActorBusinessId(actor);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: currentRows } = await client.query("SELECT * FROM fixed_expenses WHERE id = $1 AND business_id = $2", [id, businessId]);
    const current = currentRows[0];
    if (!current) throw new ApiError(404, "Fixed expense not found");
    const fallbackBaseDate = normalizeBusinessDate(current.base_date, normalizeBusinessDate(current.created_at, getMexicoCityDate()));
    const nextBaseDate = payload.base_date !== undefined
      ? normalizeBusinessDate(payload.base_date, fallbackBaseDate)
      : fallbackBaseDate;
    const { rows } = await client.query(
      `UPDATE fixed_expenses
       SET name = $1, category = $2, default_amount = $3, frequency = $4, payment_method = $5,
           due_day = $6, base_date = $7, notes = $8, is_active = $9, updated_by = $10, updated_at = NOW()
       WHERE id = $11 AND business_id = $12
       RETURNING *`,
      [payload.name ?? current.name, payload.category ?? current.category, payload.default_amount ?? current.default_amount, normalizeFrequency(payload.frequency ?? current.frequency), payload.payment_method ?? current.payment_method, payload.due_day !== undefined ? payload.due_day : current.due_day, nextBaseDate, payload.notes ?? current.notes, payload.is_active ?? current.is_active, actor.id, id, businessId]
    );
    await syncFinancialMovementReminder({ type: "fixed_expenses", row: rows[0], actor, client });
    await saveAuditLog({ business_id: businessId, usuario_id: actor.id, modulo: "finances", accion: "update_fixed_expense", entidad_tipo: "fixed_expense", entidad_id: id, detalle_anterior: { entity: "fixed_expense", entity_id: id, snapshot: mapFixedExpense(current), version: 1 }, detalle_nuevo: { entity: "fixed_expense", entity_id: id, snapshot: mapFixedExpense(rows[0]), version: 1 }, motivo: payload.notes || "", metadata: {} }, { client });
    await client.query("COMMIT");
    await ensureAutomaticReminders(actor);
    return mapFixedExpense(rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getDashboard(actor) {
  const businessId = requireActorBusinessId(actor);
  const today = getMexicoCityDate();
  const { rows } = await pool.query(
    `WITH sales_totals AS (
       SELECT COALESCE(SUM(total), 0) AS ingresos, COALESCE(SUM(total_cost), 0) AS costo
       FROM sales
       WHERE business_id = $1 AND sale_date >= $2::date - INTERVAL '30 days'
         AND ${VALID_SALE_STATUS_SQL}
     ),
     -- Approved cash refunds reduce revenue on their approval day; restocked units give their cost back.
     -- Exchanges count their difference and the cost of what was delivered (same rule as the daily cut).
     returns_totals AS (
       SELECT
         COALESCE(SUM(CASE WHEN r.resolution_type = 'exchange' THEN -r.exchange_difference ELSE r.total_returned END), 0) AS reembolsos,
         COALESCE(SUM((
           SELECT SUM(ri.quantity_returned * COALESCE(si.unit_cost, 0))
           FROM return_items ri
           INNER JOIN sale_items si ON si.id = ri.sale_item_id AND si.business_id = ri.business_id
           WHERE ri.return_id = r.id AND ri.restock = TRUE
         )), 0) - COALESCE(SUM((
           SELECT SUM(ei.quantity * COALESCE(ei.unit_cost, 0))
           FROM exchange_items ei
           WHERE ei.return_id = r.id AND r.resolution_type = 'exchange'
         )), 0) AS costo_reingresado
       FROM returns r
       INNER JOIN sales ON sales.id = r.sale_id AND sales.business_id = r.business_id
       WHERE r.business_id = $1 AND r.status = 'approved'
         AND (r.resolution_type = 'refund_cash' OR (r.resolution_type = 'exchange' AND r.exchange_difference IS NOT NULL))
         AND r.authorized_at >= $2::date - INTERVAL '30 days'
         AND COALESCE(sales.status, 'completed') <> 'cancelled'
     ),
     expenses_totals AS (
       SELECT COALESCE(SUM(amount), 0) AS gastos
       FROM expenses
       WHERE business_id = $1 AND date >= $2::date - INTERVAL '30 days' AND is_voided = FALSE
     ),
     owner_balance AS (
       SELECT COALESCE(balance, 0) AS deuda_dueno
       FROM owner_loans
       WHERE business_id = $1
       ORDER BY id DESC
       LIMIT 1
     )
     SELECT sales_totals.ingresos - returns_totals.reembolsos AS ingresos, expenses_totals.gastos,
            (sales_totals.ingresos - returns_totals.reembolsos) - (sales_totals.costo - returns_totals.costo_reingresado) AS utilidad_bruta,
            ((sales_totals.ingresos - returns_totals.reembolsos) - (sales_totals.costo - returns_totals.costo_reingresado)) - expenses_totals.gastos AS utilidad_neta,
            COALESCE(owner_balance.deuda_dueno, 0) AS deuda_dueno
     FROM sales_totals, returns_totals, expenses_totals
     LEFT JOIN owner_balance ON TRUE`,
    [businessId, today]
  );
  return rows[0];
}

module.exports = { listExpenses, createExpense, updateExpense, voidExpense, listOwnerLoans, createOwnerLoan, voidOwnerLoan, listFixedExpenses, createFixedExpense, updateFixedExpense, getDashboard };
