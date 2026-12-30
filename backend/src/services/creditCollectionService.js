const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const { recomputeDailyCut } = require("./dailyCutService");
const { requireActorBusinessId } = require("../utils/tenant");
const { getMexicoCityDate } = require("../utils/timezone");
const { normalizeBusinessDate } = require("../utils/businessDate");
const { canUseCreditCollections } = require("../utils/business");
const { emitActorAutomationEvent } = require("./automationEventService");

const VALID_SALE_STATUS_SQL = "COALESCE(sales.status, 'completed') <> 'cancelled'";
const MONEY_EPSILON = 0.005;

function roundMoney(value) {
  const numericValue = Number(value || 0);
  return Math.round((numericValue + Number.EPSILON) * 100) / 100;
}

function normalizeBalanceDue(value) {
  const rounded = roundMoney(value);
  return Math.abs(rounded) < MONEY_EPSILON ? 0 : rounded;
}

function ensureCreditCollectionsEnabled(actor) {
  if (!canUseCreditCollections(actor?.pos_type)) {
    throw new ApiError(403, "Credit collections are not available for this business type");
  }
}

function normalizeDebtorSearchKey(name, phone) {
  const normalizedName = String(name || "").trim().toLowerCase();
  const normalizedPhone = String(phone || "").replace(/\D/g, "");
  return `${normalizedName}::${normalizedPhone}`;
}

async function listDebtors(actor, filters = {}) {
  ensureCreditCollectionsEnabled(actor);
  const businessId = requireActorBusinessId(actor);

  const values = [businessId];
  const conditions = [
    "sales.payment_method = 'credit'",
    "sales.business_id = $1",
    VALID_SALE_STATUS_SQL
  ];

  if (filters.search) {
    values.push(`%${String(filters.search).trim()}%`);
    conditions.push(`(
      COALESCE(sales.customer_name, '') ILIKE $${values.length}
      OR COALESCE(sales.customer_phone, '') ILIKE $${values.length}
      OR CAST(sales.id AS TEXT) ILIKE $${values.length}
    )`);
  }

  if (String(filters.status || "") === "overdue") {
    conditions.push("COALESCE(sales.due_date, sales.sale_date + INTERVAL '30 days')::date < CURRENT_DATE");
  } else if (String(filters.status || "") === "pending") {
    conditions.push("COALESCE(sales.due_date, sales.sale_date + INTERVAL '30 days')::date >= CURRENT_DATE");
  }

  conditions.push(filters.write_off === true ? "sales.is_write_off = TRUE" : "sales.is_write_off = FALSE");

  const query = `
    WITH sale_credit_totals AS (
      SELECT
        sales.id AS sale_id,
        sales.sale_date,
        sales.due_date,
        sales.customer_name AS person,
        sales.customer_phone AS phone,
        sales.client_id,
        sales.total,
        sales.initial_payment,
        sales.send_reminder,
        sales.is_write_off,
        COALESCE(SUM(credit_payments.amount), 0) AS total_paid,
        (
          COALESCE(sales.total, 0)
          - COALESCE(sales.initial_payment, 0)
          - COALESCE(SUM(credit_payments.amount), 0)
        ) AS raw_balance_due
      FROM sales
      LEFT JOIN credit_payments
        ON credit_payments.sale_id = sales.id
        AND credit_payments.business_id = sales.business_id
      WHERE ${conditions.join(" AND ")}
      GROUP BY sales.id
    )
    SELECT
      sale_credit_totals.sale_id,
      sale_credit_totals.sale_date,
      sale_credit_totals.person,
      sale_credit_totals.phone,
      sale_credit_totals.client_id,
      sale_credit_totals.total,
      sale_credit_totals.initial_payment,
      sale_credit_totals.send_reminder,
      sale_credit_totals.is_write_off,
      sale_credit_totals.total_paid,
      CASE
        WHEN ABS(sale_credit_totals.raw_balance_due) < 0.005 THEN 0
        WHEN sale_credit_totals.raw_balance_due < 0 THEN 0
        ELSE ROUND(sale_credit_totals.raw_balance_due::numeric, 2)
      END AS balance_due,
      GREATEST(CURRENT_DATE - COALESCE(sale_credit_totals.due_date, sale_credit_totals.sale_date + INTERVAL '30 days')::date, 0) AS days_overdue,
      CASE
        WHEN (
          CASE
            WHEN ABS(sale_credit_totals.raw_balance_due) < 0.005 THEN 0
            WHEN sale_credit_totals.raw_balance_due < 0 THEN 0
            ELSE ROUND(sale_credit_totals.raw_balance_due::numeric, 2)
          END
        ) <= 0 THEN 'settled'
        WHEN COALESCE(sale_credit_totals.due_date, sale_credit_totals.sale_date + INTERVAL '30 days')::date < CURRENT_DATE THEN 'overdue'
        ELSE 'pending'
      END AS status
    FROM sale_credit_totals
    ${filters.includeSettled ? "" : `WHERE (
      CASE
        WHEN ABS(sale_credit_totals.raw_balance_due) < 0.005 THEN 0
        WHEN sale_credit_totals.raw_balance_due < 0 THEN 0
        ELSE ROUND(sale_credit_totals.raw_balance_due::numeric, 2)
      END
    ) > 0`}
    ORDER BY sale_credit_totals.sale_date DESC, sale_credit_totals.sale_id DESC
  `;

  const { rows } = await pool.query(query, values);
  return rows.map((row) => ({
    ...row,
    sale_date: normalizeBusinessDate(row.sale_date, row.sale_date),
    due_date: row.due_date ? normalizeBusinessDate(row.due_date, row.due_date) : null,
    client_id: row.client_id ? Number(row.client_id) : null,
    total: Number(row.total || 0),
    initial_payment: Number(row.initial_payment || 0),
    balance_due: Number(row.balance_due || 0),
    total_paid: Number(row.total_paid || 0),
    days_overdue: Number(row.days_overdue || 0)
  }));
}

async function updateReminderPreference(saleId, sendReminder, actor) {
  ensureCreditCollectionsEnabled(actor);
  const businessId = requireActorBusinessId(actor);

  const { rows } = await pool.query(
    `UPDATE sales
     SET send_reminder = $1
     WHERE id = $2
       AND payment_method = 'credit'
       AND business_id = $3
       AND ${VALID_SALE_STATUS_SQL}
     RETURNING id AS sale_id, send_reminder`,
    [sendReminder, saleId, businessId]
  );

  if (!rows[0]) {
    throw new ApiError(404, "Credit sale not found");
  }

  return rows[0];
}

async function getReminderContext(saleId, actor) {
  ensureCreditCollectionsEnabled(actor);
  const businessId = requireActorBusinessId(actor);

  const { rows } = await pool.query(
    `SELECT
       sales.id AS sale_id,
       sales.customer_name,
       sales.customer_phone,
       sales.total,
       sales.initial_payment,
       sales.balance_due,
       sales.send_reminder,
       COALESCE(SUM(credit_payments.amount), 0) AS total_paid,
       COALESCE(STRING_AGG(DISTINCT COALESCE(NULLIF(sale_items.product_name_snapshot, ''), products.name), ', '), 'tu compra') AS product_names
     FROM sales
     LEFT JOIN credit_payments
       ON credit_payments.sale_id = sales.id
      AND credit_payments.business_id = sales.business_id
     LEFT JOIN sale_items
       ON sale_items.sale_id = sales.id
      AND sale_items.business_id = sales.business_id
     LEFT JOIN products
       ON products.id = sale_items.product_id
      AND products.business_id = sales.business_id
     WHERE sales.id = $1
       AND sales.payment_method = 'credit'
       AND sales.business_id = $2
       AND ${VALID_SALE_STATUS_SQL}
     GROUP BY sales.id`,
    [saleId, businessId]
  );

  if (!rows[0]) {
    throw new ApiError(404, "Credit sale not found");
  }

  return rows[0];
}

async function listPaymentsBySale(saleId, actor) {
  ensureCreditCollectionsEnabled(actor);
  const businessId = requireActorBusinessId(actor);

  const { rows } = await pool.query(
    `SELECT
       credit_payments.id,
       credit_payments.sale_id,
       credit_payments.payment_date,
       credit_payments.amount,
       credit_payments.payment_method,
       credit_payments.notes,
       credit_payments.created_at,
       sales.total AS sale_total,
       sales.balance_due,
       sales.customer_name,
       sales.customer_phone,
       COALESCE(items.items, '[]'::json) AS sale_items
     FROM credit_payments
     INNER JOIN sales
       ON sales.id = credit_payments.sale_id
      AND sales.business_id = credit_payments.business_id
     LEFT JOIN LATERAL (
       SELECT json_agg(json_build_object(
         'product_id', sale_items.product_id,
         'product_name', COALESCE(NULLIF(sale_items.product_name_snapshot, ''), products.name),
         'quantity', sale_items.quantity,
         'unidad_de_venta', sale_items.unidad_de_venta,
         'unit_price', sale_items.unit_price,
         'subtotal', sale_items.subtotal
       ) ORDER BY sale_items.id ASC) AS items
       FROM sale_items
       INNER JOIN products
         ON products.id = sale_items.product_id
        AND products.business_id = sale_items.business_id
       WHERE sale_items.sale_id = sales.id
         AND sale_items.business_id = sales.business_id
     ) items ON TRUE
     WHERE credit_payments.sale_id = $1 AND credit_payments.business_id = $2
     ORDER BY credit_payments.payment_date DESC, credit_payments.id DESC`,
    [saleId, businessId]
  );

  return rows.map((row) => ({
    ...row,
    payment_date: normalizeBusinessDate(row.payment_date, row.payment_date),
    amount: Number(row.amount || 0),
    sale_total: Number(row.sale_total || 0),
    balance_due: Number(row.balance_due || 0),
    sale_items: Array.isArray(row.sale_items) ? row.sale_items.map((item) => ({
      ...item,
      quantity: Number(item.quantity || 0),
      unit_price: Number(item.unit_price || 0),
      subtotal: Number(item.subtotal || 0)
    })) : []
  }));
}

async function listDebtorSuggestions(actor, search = "") {
  ensureCreditCollectionsEnabled(actor);
  const businessId = requireActorBusinessId(actor);
  const term = String(search || "").trim();
  if (!term) {
    return [];
  }

  const { rows } = await pool.query(
    `SELECT
       sales.customer_name,
       sales.customer_phone,
       COUNT(*)::int AS sale_count,
       COALESCE(SUM(sales.balance_due), 0) AS pending_balance,
       MAX(sales.sale_date) AS last_sale_date
     FROM sales
     LEFT JOIN clients c
       ON c.business_id = sales.business_id
       AND LOWER(TRIM(c.name)) = LOWER(TRIM(sales.customer_name))
       AND LOWER(TRIM(COALESCE(c.phone, ''))) = LOWER(TRIM(COALESCE(sales.customer_phone, '')))
     WHERE sales.business_id = $1
       AND sales.payment_method = 'credit'
       AND COALESCE(sales.status, 'completed') <> 'cancelled'
       AND (
         COALESCE(sales.customer_name, '') ILIKE $2
         OR COALESCE(sales.customer_phone, '') ILIKE $2
       )
       AND COALESCE(sales.customer_name, '') <> ''
       AND (c.id IS NULL OR c.is_active = TRUE)
     GROUP BY sales.customer_name, sales.customer_phone
     ORDER BY MAX(sales.sale_date) DESC, sales.customer_name ASC
     LIMIT 8`,
    [businessId, `%${term}%`]
  );

  const deduped = new Map();
  rows.forEach((row) => {
    const key = normalizeDebtorSearchKey(row.customer_name, row.customer_phone);
    if (!deduped.has(key)) {
      const phone = row.customer_phone || null;
      deduped.set(key, {
        match_key: key,
        customer_name: row.customer_name,
        customer_phone: phone,
        sale_count: Number(row.sale_count || 0),
        pending_balance: Number(row.pending_balance || 0),
        last_sale_date: normalizeBusinessDate(row.last_sale_date, row.last_sale_date),
        selection_label: phone ? `${row.customer_name} · ${phone}` : row.customer_name
      });
    }
  });
  return Array.from(deduped.values());
}

async function getCreditSaleSummary(saleId, actor) {
  ensureCreditCollectionsEnabled(actor);
  const businessId = requireActorBusinessId(actor);
  const { rows } = await pool.query(
    `SELECT
       sales.id AS sale_id,
       sales.sale_date,
       sales.customer_name,
       sales.customer_phone,
       sales.total,
       sales.initial_payment,
       sales.balance_due,
       COALESCE(payments.total_paid, 0) AS total_paid,
       COALESCE(items.items, '[]'::json) AS items
     FROM sales
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(credit_payments.amount), 0) AS total_paid
       FROM credit_payments
       WHERE credit_payments.sale_id = sales.id
         AND credit_payments.business_id = sales.business_id
     ) payments ON TRUE
     LEFT JOIN LATERAL (
       SELECT json_agg(json_build_object(
         'product_id', sale_items.product_id,
         'product_name', COALESCE(NULLIF(sale_items.product_name_snapshot, ''), products.name),
         'quantity', sale_items.quantity,
         'unidad_de_venta', sale_items.unidad_de_venta,
         'unit_price', sale_items.unit_price,
         'subtotal', sale_items.subtotal
       ) ORDER BY sale_items.id ASC) AS items
       FROM sale_items
       INNER JOIN products
         ON products.id = sale_items.product_id
        AND products.business_id = sale_items.business_id
       WHERE sale_items.sale_id = sales.id
         AND sale_items.business_id = sales.business_id
     ) items ON TRUE
     WHERE sales.id = $1
       AND sales.business_id = $2
       AND sales.payment_method = 'credit'
       AND ${VALID_SALE_STATUS_SQL}`,
    [saleId, businessId]
  );

  if (!rows[0]) {
    throw new ApiError(404, "Credit sale not found");
  }

  return {
    sale_id: Number(rows[0].sale_id),
    sale_date: normalizeBusinessDate(rows[0].sale_date, rows[0].sale_date),
    customer_name: rows[0].customer_name || null,
    customer_phone: rows[0].customer_phone || null,
    total: Number(rows[0].total || 0),
    initial_payment: Number(rows[0].initial_payment || 0),
    total_paid: Number(rows[0].total_paid || 0),
    balance_due: Number(rows[0].balance_due || 0),
    items: Array.isArray(rows[0].items) ? rows[0].items.map((item) => ({
      ...item,
      quantity: Number(item.quantity || 0),
      unit_price: Number(item.unit_price || 0),
      subtotal: Number(item.subtotal || 0)
    })) : []
  };
}

async function createPayment(saleId, payload, actor) {
  ensureCreditCollectionsEnabled(actor);
  const businessId = requireActorBusinessId(actor);
  const client = await pool.connect();
  let released = false;

  try {
    await client.query("BEGIN");

    const { rows: saleRows } = await client.query(
      `SELECT *
       FROM sales
       WHERE id = $1
         AND payment_method = 'credit'
         AND business_id = $2
         AND COALESCE(status, 'completed') <> 'cancelled'
       FOR UPDATE`,
      [saleId, businessId]
    );

    const sale = saleRows[0];

    if (!sale) {
      throw new ApiError(404, "Credit sale not found");
    }

    const amount = roundMoney(payload.amount);

    if (amount <= 0) {
      throw new ApiError(400, "Payment amount must be greater than zero");
    }

    const { rows: totalsRows } = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS paid
       FROM credit_payments
       WHERE sale_id = $1 AND business_id = $2`,
      [saleId, businessId]
    );

    const totalPaidBeforePayment = roundMoney(Number(sale.initial_payment || 0) + Number(totalsRows[0]?.paid || 0));
    const authoritativeBalanceDue = normalizeBalanceDue(roundMoney(Number(sale.total || 0)) - totalPaidBeforePayment);

    if (amount > authoritativeBalanceDue + MONEY_EPSILON) {
      throw new ApiError(400, "Payment amount cannot exceed pending balance");
    }

    const paymentDate = normalizeBusinessDate(payload.payment_date, getMexicoCityDate());

    const { rows: paymentRows } = await client.query(
      `INSERT INTO credit_payments (sale_id, business_id, payment_date, amount, payment_method, notes)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        saleId,
        businessId,
        paymentDate,
        amount,
        payload.payment_method,
        payload.notes || ""
      ]
    );

    const totalPaid = roundMoney(totalPaidBeforePayment + amount);
    const balanceDue = normalizeBalanceDue(roundMoney(Number(sale.total || 0)) - totalPaid);

    const { rows: updatedRows } = await client.query(
      `UPDATE sales
       SET balance_due = $1
       WHERE id = $2 AND business_id = $3
       RETURNING *`,
      [balanceDue, saleId, businessId]
    );

    await emitActorAutomationEvent(
      actor,
      "credit_payment_received",
      {
        sale_id: saleId,
        payment_id: paymentRows[0].id,
        amount,
        payment_method: payload.payment_method,
        payment_date: paymentDate,
        previous_balance_due: authoritativeBalanceDue,
        balance_due: Number(balanceDue)
      },
      { client }
    );

    await client.query("COMMIT");
    client.release();
    released = true;
    // El abono ya se guardo: contestar error aqui haria que lo cobren dos veces.
    await recomputeDailyCut(paymentDate, actor).catch((error) => console.error("[createPayment] recomputeDailyCut error:", error.message));
    const saleDate = normalizeBusinessDate(sale.sale_date, sale.sale_date);
    if (saleDate && paymentDate !== saleDate) {
      await recomputeDailyCut(saleDate, actor).catch((error) => console.error("[createPayment] recomputeDailyCut error:", error.message));
    }

    return {
      payment: {
        ...paymentRows[0],
        payment_date: normalizeBusinessDate(paymentRows[0].payment_date, paymentRows[0].payment_date)
      },
      sale: {
        ...updatedRows[0],
        sale_date: normalizeBusinessDate(updatedRows[0].sale_date, updatedRows[0].sale_date)
      }
    };
  } catch (error) {
    if (!released) await client.query("ROLLBACK");
    throw error;
  } finally {
    if (!released) client.release();
  }
}

async function settleGroup(saleIds, actor) {
  ensureCreditCollectionsEnabled(actor);
  const businessId = requireActorBusinessId(actor);

  if (!Array.isArray(saleIds) || saleIds.length === 0) {
    throw new ApiError(400, "saleIds must be a non-empty array");
  }

  const validIds = saleIds.map((id) => {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, `Invalid sale id: ${id}`);
    return n;
  });

  const orderedIds = [...validIds].sort((a, b) => a - b);

  const client = await pool.connect();
  const settledIds = [];

  try {
    await client.query("BEGIN");

    const { rows: saleRows } = await client.query(
      `SELECT *
       FROM sales
       WHERE id = ANY($1::int[])
         AND business_id = $2
         AND payment_method = 'credit'
         AND COALESCE(status, 'completed') <> 'cancelled'
         AND balance_due > 0
       FOR UPDATE`,
      [orderedIds, businessId]
    );
    const saleById = new Map(saleRows.map((row) => [row.id, row]));

    const { rows: totalsRows } = await client.query(
      `SELECT sale_id, COALESCE(SUM(amount), 0) AS paid
       FROM credit_payments
       WHERE sale_id = ANY($1::int[]) AND business_id = $2
       GROUP BY sale_id`,
      [orderedIds, businessId]
    );
    const paidBySaleId = new Map(totalsRows.map((row) => [row.sale_id, row.paid]));

    for (const saleId of validIds) {
      const sale = saleById.get(saleId);
      if (!sale) continue;

      const totalPaidSoFar = roundMoney(Number(sale.initial_payment || 0) + Number(paidBySaleId.get(saleId) || 0));
      const authoritativeBalance = normalizeBalanceDue(roundMoney(Number(sale.total || 0)) - totalPaidSoFar);

      if (authoritativeBalance <= MONEY_EPSILON) continue;

      const paymentDate = getMexicoCityDate();

      const { rows: paymentRows } = await client.query(
        `INSERT INTO credit_payments (sale_id, business_id, payment_date, amount, payment_method, notes)
         VALUES ($1, $2, $3, $4, 'cash', '')
         RETURNING *`,
        [saleId, businessId, paymentDate, authoritativeBalance]
      );

      await client.query(
        `UPDATE sales SET balance_due = 0 WHERE id = $1 AND business_id = $2`,
        [saleId, businessId]
      );

      await emitActorAutomationEvent(
        actor,
        "credit_payment_received",
        {
          sale_id: saleId,
          payment_id: paymentRows[0].id,
          amount: authoritativeBalance,
          payment_method: "cash",
          payment_date: paymentDate,
          previous_balance_due: authoritativeBalance,
          balance_due: 0
        },
        { client }
      );

      settledIds.push(saleId);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  await recomputeDailyCut(getMexicoCityDate(), actor).catch((error) => console.error("[settleGroup] recomputeDailyCut error:", error.message));
  return { settled: settledIds.length, saleIds: settledIds };
}

async function exportDebtorsExcel(actor, filters = {}) {
  const rows = await listDebtors(actor, filters);

  const ExcelJS = require("exceljs");
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Cartera vencida");

  worksheet.columns = [
    { header: "# Venta", key: "sale_id", width: 10 },
    { header: "Fecha", key: "sale_date", width: 14 },
    { header: "Cliente", key: "person", width: 28 },
    { header: "Teléfono", key: "phone", width: 16 },
    { header: "Total venta", key: "total", width: 14 },
    { header: "Abonado", key: "total_paid", width: 14 },
    { header: "Saldo pendiente", key: "balance_due", width: 16 },
    { header: "Días vencido", key: "days_overdue", width: 14 },
    { header: "Estado", key: "status_label", width: 12 }
  ];

  const statusMap = { settled: "Liquidado", overdue: "Vencido", pending: "Pendiente" };

  rows.forEach((row) => {
    worksheet.addRow({
      sale_id: row.sale_id,
      sale_date: row.sale_date,
      person: row.person || "",
      phone: row.phone || "",
      total: Number(row.total),
      total_paid: Number(row.total_paid),
      balance_due: Number(row.balance_due),
      days_overdue: Number(row.days_overdue),
      status_label: statusMap[row.status] || row.status
    });
  });

  worksheet.getRow(1).font = { bold: true };
  worksheet.views = [{ state: "frozen", ySplit: 1 }];

  const totalBalance = rows.reduce((sum, r) => sum + Number(r.balance_due), 0);
  const summaryRow = worksheet.addRow({
    sale_id: "",
    sale_date: "",
    person: "TOTAL",
    phone: "",
    total: rows.reduce((sum, r) => sum + Number(r.total), 0),
    total_paid: rows.reduce((sum, r) => sum + Number(r.total_paid), 0),
    balance_due: totalBalance,
    days_overdue: "",
    status_label: `${rows.length} registros`
  });
  summaryRow.font = { bold: true };

  const buffer = await workbook.xlsx.writeBuffer();
  const today = new Date().toISOString().slice(0, 10);
  return { buffer, filename: `cartera-vencida-${today}.xlsx` };
}

async function exportDebtorsPdf(actor, filters = {}) {
  const rows = await listDebtors(actor, filters);
  const PDFDocument = require("pdfkit");

  const doc = new PDFDocument({ margin: 36, size: "A4" });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));

  let pageCount = 1;
  const HEADER_HEIGHT = 20;
  const ROW_HEIGHT = 18;

  const drawColumnHeaders = () => {
    const y = doc.y;
    doc.fontSize(8).font("Helvetica-Bold").fillColor("#000");
    doc.text("#",            36,  y, { lineBreak: false, width: 30 });
    doc.text("Fecha",        70,  y, { lineBreak: false, width: 60 });
    doc.text("Cliente",     134,  y, { lineBreak: false, width: 140 });
    doc.text("Total",       278,  y, { lineBreak: false, width: 65 });
    doc.text("Abonado",     347,  y, { lineBreak: false, width: 65 });
    doc.text("Saldo",       416,  y, { lineBreak: false, width: 65 });
    doc.text("Días",        485,  y, { lineBreak: false, width: 35 });
    doc.text("Estado",      524,  y, { lineBreak: false });
    doc.y = y + HEADER_HEIGHT;
    const lineY = doc.y;
    doc.moveTo(36, lineY).lineTo(559, lineY).stroke("#ccc");
    doc.y = lineY + 6;
  };

  const fmt = (n) => `$${Number(n).toLocaleString("es-MX", { minimumFractionDigits: 2 })}`;
  const statusMap = { settled: "Liquidado", overdue: "Vencido", pending: "Pendiente" };

  doc.fontSize(16).font("Helvetica-Bold").fillColor("#000").text("Cartera vencida", { align: "center" });
  doc.fontSize(10).font("Helvetica").fillColor("#666").text(
    `Generado: ${new Date().toLocaleDateString("es-MX")} — ${rows.length} registros`,
    { align: "center" }
  );
  doc.moveDown(0.5);
  doc.moveTo(36, doc.y).lineTo(559, doc.y).stroke("#ccc");
  doc.moveDown(0.5);
  drawColumnHeaders();

  rows.forEach((row, index) => {
    if (doc.y > 740 && index < rows.length - 1) {
      const footerY = doc.page.height - doc.page.margins.bottom - 10;
      doc.fontSize(8).font("Helvetica").fillColor("#999")
        .text(`Página ${pageCount}`, 36, footerY, { width: 523, align: "right", lineBreak: false });
      pageCount++;
      doc.addPage();
      drawColumnHeaders();
    }

    const rowY = doc.y;
    if (index % 2 === 0) {
      doc.rect(36, rowY - 1, 523, ROW_HEIGHT).fill("#f9f9f9");
    }

    const statusColor = row.status === "overdue" ? "#ef4444" : row.status === "pending" ? "#f59e0b" : "#22c55e";
    const nombre = (row.person || "—").length > 22 ? (row.person || "—").substring(0, 22) + "…" : (row.person || "—");

    doc.fontSize(8).font("Helvetica").fillColor("#000");
    doc.text(String(row.sale_id),           36,  rowY, { lineBreak: false, width: 30 });
    doc.text(String(row.sale_date || ""),   70,  rowY, { lineBreak: false, width: 60 });
    doc.text(nombre,                       134,  rowY, { lineBreak: false, width: 140 });
    doc.text(fmt(row.total),               278,  rowY, { lineBreak: false, width: 65 });
    doc.text(fmt(row.total_paid),          347,  rowY, { lineBreak: false, width: 65 });
    doc.text(fmt(row.balance_due),         416,  rowY, { lineBreak: false, width: 65 });
    doc.text(String(row.days_overdue || 0), 485, rowY, { lineBreak: false, width: 35 });
    doc.fillColor(statusColor).text(statusMap[row.status] || row.status, 524, rowY, { lineBreak: false });
    doc.y = rowY + ROW_HEIGHT;
  });

  doc.moveDown(0.5);
  const totalBalance = rows.reduce((sum, r) => sum + Number(r.balance_due), 0);
  const totalVenta = rows.reduce((sum, r) => sum + Number(r.total), 0);
  const totalAbonado = rows.reduce((sum, r) => sum + Number(r.total_paid), 0);
  doc.fontSize(9).font("Helvetica-Bold").fillColor("#000");
  doc.text(
    `Total cartera: ${fmt(totalVenta)}   Cobrado: ${fmt(totalAbonado)}   Saldo pendiente: ${fmt(totalBalance)}`,
    36, doc.y, { width: 523, align: "right", lineBreak: false }
  );
  doc.y = doc.y + 16;

  const footerY2 = doc.page.height - doc.page.margins.bottom - 10;
  if (doc.y < footerY2) {
    doc.fontSize(8).font("Helvetica").fillColor("#999")
      .text(`Página ${pageCount}`, 36, footerY2, { width: 523, align: "right", lineBreak: false });
  }

  doc.end();
  await new Promise((r) => doc.on("end", r));
  const buffer = Buffer.concat(chunks);
  const today = new Date().toISOString().slice(0, 10);
  return { buffer, filename: `cartera-vencida-${today}.pdf` };
}

async function updateDebtorContact(saleId, businessId, { customer_name, customer_phone }) {
  if (!customer_name?.trim()) throw new ApiError(400, "El nombre del cliente es requerido");
  const { rows } = await pool.query(
    `UPDATE sales
     SET customer_name = $1, customer_phone = $2
     WHERE id = $3 AND business_id = $4 AND payment_method = 'credit'
       AND COALESCE(status, 'completed') <> 'cancelled'
     RETURNING id`,
    [customer_name.trim(), customer_phone?.trim() ?? "", saleId, businessId]
  );
  if (!rows.length) throw new ApiError(404, "Deudor no encontrado");
  return rows[0];
}

async function cancelDebt(saleId, businessId, cancelledBy) {
  const { rows } = await pool.query(
    `UPDATE sales
     SET status = 'cancelled', cancelled_by = $1, cancelled_at = NOW(),
         cancellation_reason = 'Eliminado manualmente desde panel de deudores',
         is_write_off = TRUE
     WHERE id = $2 AND business_id = $3 AND payment_method = 'credit'
       AND COALESCE(status, 'completed') <> 'cancelled'
     RETURNING id`,
    [cancelledBy, saleId, businessId]
  );
  if (!rows.length) throw new ApiError(404, "Deudor no encontrado o ya cancelado");
  return rows[0];
}

async function writeOffDebt(saleId, businessId) {
  const { rows } = await pool.query(
    `UPDATE sales
     SET is_write_off = TRUE
     WHERE id = $1 AND business_id = $2 AND payment_method = 'credit'
       AND COALESCE(status, 'completed') <> 'cancelled'
     RETURNING id`,
    [saleId, businessId]
  );
  if (!rows.length) throw new ApiError(404, "Deudor no encontrado");
  return rows[0];
}

async function listCancelledWriteOffClientIds(businessId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT client_id
     FROM sales
     WHERE business_id = $1
       AND payment_method = 'credit'
       AND status = 'cancelled'
       AND is_write_off = TRUE
       AND client_id IS NOT NULL`,
    [businessId]
  );
  return rows.map((r) => r.client_id);
}

module.exports = {
  listDebtors,
  listDebtorSuggestions,
  listPaymentsBySale,
  getCreditSaleSummary,
  createPayment,
  updateReminderPreference,
  getReminderContext,
  settleGroup,
  exportDebtorsExcel,
  exportDebtorsPdf,
  updateDebtorContact,
  cancelDebt,
  writeOffDebt,
  listCancelledWriteOffClientIds
};
