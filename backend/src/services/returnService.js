const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const { requireActorBusinessId } = require("../utils/tenant");
const { normalizeRole } = require("../utils/roles");
const { recomputeDailyCut } = require("./dailyCutService");
const { getProductDetail } = require("./productService");
const { getMexicoCityDate } = require("../utils/timezone");
const { controlsStock } = require("../utils/business");

const MANAGER_ROLES = new Set(["superusuario", "admin", "gerente"]);
const CASHIER_ROLES = new Set(["cajero"]);

function isManagerRole(role) {
  return MANAGER_ROLES.has(normalizeRole(role));
}

function isCashierRole(role) {
  return CASHIER_ROLES.has(normalizeRole(role));
}

function canInitiateReturn(role) {
  return isManagerRole(role) || isCashierRole(role);
}

function mapReturnRow(row) {
  return {
    id: row.id,
    sale_id: row.sale_id,
    business_id: row.business_id,
    return_date: row.return_date,
    return_reason: row.return_reason,
    resolution_type: row.resolution_type,
    total_returned: Number(row.total_returned),
    status: row.status,
    initiated_by: row.initiated_by,
    authorized_by: row.authorized_by ?? null,
    authorized_at: row.authorized_at ?? null,
    notes: row.notes ?? null,
    created_at: row.created_at,
    exchange_items: []
  };
}

function mapReturnItemRow(row) {
  return {
    id: row.id,
    return_id: row.return_id,
    sale_item_id: row.sale_item_id,
    product_id: row.product_id,
    business_id: row.business_id,
    quantity_returned: Number(row.quantity_returned),
    unit_price: Number(row.unit_price),
    subtotal_returned: Number(row.subtotal_returned),
    restock: row.restock,
    created_at: row.created_at
  };
}

async function fetchReturnWithItems(client, returnId, businessId) {
  const { rows: returnRows } = await client.query(
    `SELECT * FROM returns WHERE id = $1 AND business_id = $2`,
    [returnId, businessId]
  );
  if (!returnRows[0]) throw new ApiError(404, "Return not found");

  const { rows: itemRows } = await client.query(
    `SELECT * FROM return_items WHERE return_id = $1 ORDER BY id ASC`,
    [returnId]
  );

  const exItemsResult = await client.query(
    `SELECT ei.*, p.name AS product_name, p.unidad_de_venta
     FROM exchange_items ei
     JOIN products p ON p.id = ei.product_id
     WHERE ei.return_id = $1`,
    [returnId]
  );

  return {
    ...mapReturnRow(returnRows[0]),
    items: itemRows.map(mapReturnItemRow),
    exchange_items: exItemsResult.rows
  };
}

async function createReturn(saleId, body, actor) {
  const businessId = requireActorBusinessId(actor);
  const { items, resolution_type, return_reason, notes } = body;
  const isExchange = resolution_type === "exchange";
  const requestedExchangeItems = isExchange && Array.isArray(body.exchange_items) ? body.exchange_items : [];

  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, "items must be a non-empty array");
  }
  if (!resolution_type) throw new ApiError(400, "resolution_type is required");
  if (!return_reason || !String(return_reason).trim()) {
    throw new ApiError(400, "return_reason is required");
  }
  if (isExchange && requestedExchangeItems.length === 0) {
    throw new ApiError(400, "Se requiere al menos un producto de intercambio cuando la resolucion es intercambio");
  }

  const normalizedRole = normalizeRole(actor?.role);
  if (!canInitiateReturn(normalizedRole)) {
    throw new ApiError(403, "Insufficient role to create a return");
  }

  const roundMoney2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
  // Same price the search shows (offers included); 404 if the product belongs to another business.
  const exchangeItems = [];
  for (const item of requestedExchangeItems) {
    const product = await getProductDetail(Number(item.product_id), actor);
    const quantity = Number(item.quantity);
    const unitPrice = Number(product.effective_price ?? product.price);
    exchangeItems.push({ productId: Number(product.id), quantity, unitPrice, subtotal: roundMoney2(quantity * unitPrice) });
  }

  const client = await pool.connect();
  let result;
  let approved = false;
  try {
    await client.query("BEGIN");

    // FOR UPDATE serializes concurrent returns on the same sale, so the limits below hold.
    const { rows: saleRows } = await client.query(
      `SELECT id, status, payment_method, subtotal, total FROM sales WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [saleId, businessId]
    );
    if (!saleRows[0]) throw new ApiError(404, "Sale not found");
    const sale = saleRows[0];
    if ((sale.status || "completed") === "cancelled") {
      throw new ApiError(409, "Cannot create a return for a cancelled sale");
    }
    // Pending: refunding credit sales needs a balance adjustment that does not exist yet.
    if (resolution_type === "refund_cash" && sale.payment_method === "credit") {
      throw new ApiError(409, "No se puede reembolsar en efectivo una venta a crédito. Usa nota de crédito o cambio de producto.");
    }

    const saleItemIds = items.map((i) => Number(i.sale_item_id));
    const { rows: saleItemRows } = await client.query(
      `SELECT id, product_id, quantity, unit_price FROM sale_items
       WHERE sale_id = $1 AND business_id = $2 AND id = ANY($3::int[])`,
      [saleId, businessId, saleItemIds]
    );
    const saleItemMap = new Map(saleItemRows.map((r) => [r.id, r]));

    for (const saleItemId of saleItemIds) {
      if (!saleItemMap.has(saleItemId)) {
        throw new ApiError(400, `sale_item_id ${saleItemId} does not belong to sale ${saleId}`);
      }
      if (!saleItemMap.get(saleItemId).product_id) {
        throw new ApiError(400, "La devolución de kits no está disponible");
      }
    }

    // Previous returns that still count against the sale: approved and pending (rejected ones free it up).
    const { rows: alreadyReturnedRows } = await client.query(
      `SELECT ri.sale_item_id, COALESCE(SUM(ri.quantity_returned), 0) AS returned_qty
       FROM return_items ri
       JOIN returns r ON r.id = ri.return_id
       WHERE ri.sale_item_id = ANY($1::int[])
         AND r.business_id = $2
         AND r.status IN ('approved', 'pending')
       GROUP BY ri.sale_item_id`,
      [saleItemIds, businessId]
    );
    const alreadyReturnedMap = new Map(
      alreadyReturnedRows.map((r) => [Number(r.sale_item_id), Number(r.returned_qty)])
    );
    const { rows: returnedAmountRows } = await client.query(
      `SELECT COALESCE(SUM(total_returned), 0) AS amount
       FROM returns WHERE sale_id = $1 AND business_id = $2 AND status IN ('approved', 'pending')`,
      [saleId, businessId]
    );
    const alreadyReturnedAmount = Number(returnedAmountRows[0].amount);

    // Line prices are pre cart-discount; scale them so refunds match what the customer actually paid.
    const saleSubtotal = Number(sale.subtotal);
    const discountFactor = saleSubtotal > 0 ? Math.min(Number(sale.total) / saleSubtotal, 1) : 1;
    const roundMoney5 = (value) => Math.round(value * 100000) / 100000;

    let totalReturned = 0;
    const requestedQty = new Map();
    const normalizedItems = [];
    for (const item of items) {
      const saleItemId = Number(item.sale_item_id);
      const qtyReturned = Number(item.quantity_returned);
      const saleItem = saleItemMap.get(saleItemId);
      const alreadyReturned = (alreadyReturnedMap.get(saleItemId) ?? 0) + (requestedQty.get(saleItemId) ?? 0);
      const available = Number(saleItem.quantity) - alreadyReturned;
      if (!(qtyReturned > 0)) {
        throw new ApiError(400, `quantity_returned must be greater than 0 for sale_item_id ${saleItemId}`);
      }
      if (qtyReturned > available + 1e-9) {
        throw new ApiError(
          409,
          `quantity_returned (${qtyReturned}) exceeds returnable quantity (${available}) for sale_item_id ${saleItemId}`
        );
      }
      requestedQty.set(saleItemId, (requestedQty.get(saleItemId) ?? 0) + qtyReturned);
      const unitPrice = roundMoney5(Number(saleItem.unit_price) * discountFactor);
      const subtotal = roundMoney5(unitPrice * qtyReturned);
      totalReturned = roundMoney5(totalReturned + subtotal);
      normalizedItems.push({ saleItemId, productId: Number(saleItem.product_id), qtyReturned, unitPrice, subtotal, restock: item.restock !== false && controlsStock(actor.pos_type) });
    }
    if (alreadyReturnedAmount + totalReturned > Number(sale.total) + 0.01) {
      throw new ApiError(409, `El monto a devolver excede lo cobrado en la venta (disponible: ${Math.max(Number(sale.total) - alreadyReturnedAmount, 0).toFixed(2)})`);
    }

    // > 0 is charged to the customer, < 0 is handed back in cash.
    const exchangeDifference = isExchange
      ? roundMoney2(exchangeItems.reduce((sum, item) => sum + item.subtotal, 0) - totalReturned)
      : null;
    const differenceMethod = exchangeDifference > 0 ? body.exchange_difference_payment_method : exchangeDifference < 0 ? "cash" : null;
    if (exchangeDifference < 0 && sale.payment_method === "credit") {
      throw new ApiError(409, "En una venta a crédito no se puede cambiar por algo más barato, porque habría que regresar dinero que quizá no se ha pagado. Elige un producto de igual o mayor precio, o usa nota de crédito.");
    }
    // The cashier already told the customer an amount: never record a different one silently.
    if (isExchange && body.exchange_difference != null && Math.abs(Number(body.exchange_difference) - exchangeDifference) > 0.011) {
      throw new ApiError(409, `La diferencia correcta es $${Math.abs(exchangeDifference).toFixed(2)} ${exchangeDifference < 0 ? "a regresar" : "a cobrar"}. El precio cambió: quita el producto y vuelve a agregarlo.`);
    }
    if (exchangeDifference > 0 && !differenceMethod) {
      throw new ApiError(400, "Elige el método de cobro de la diferencia");
    }

    const isManager = isManagerRole(normalizedRole);
    const status = isManager ? "approved" : "pending";
    const authorizedBy = isManager ? actor.id : null;

    // authorized_at uses NOW() (session TZ = CDMX, see db/pool.js) so the cut lands on the business day.
    const { rows: returnRows } = await client.query(
      `INSERT INTO returns
         (sale_id, business_id, return_reason, resolution_type, total_returned,
          status, initiated_by, authorized_by, authorized_at, notes,
          exchange_difference, exchange_difference_payment_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::boolean THEN NOW() END, $10, $11, $12)
       RETURNING *`,
      [
        saleId,
        businessId,
        String(return_reason).trim(),
        resolution_type,
        totalReturned,
        status,
        actor.id,
        authorizedBy,
        isManager,
        notes ?? null,
        exchangeDifference,
        differenceMethod
      ]
    );
    const returnRecord = returnRows[0];

    for (const item of normalizedItems) {
      await client.query(
        `INSERT INTO return_items
           (return_id, sale_item_id, product_id, business_id,
            quantity_returned, unit_price, subtotal_returned, restock)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [returnRecord.id, item.saleItemId, item.productId, businessId, item.qtyReturned, item.unitPrice, item.subtotal, item.restock]
      );
    }

    if (status === "approved") {
      for (const item of normalizedItems) {
        if (item.restock) {
          await client.query(
            `UPDATE products SET stock = stock + $1, updated_at = NOW()
             WHERE id = $2 AND business_id = $3`,
            [item.qtyReturned, item.productId, businessId]
          );
        }
      }
    }

    for (const ei of exchangeItems) {
      await client.query(
        `INSERT INTO exchange_items (return_id, product_id, business_id, quantity, unit_price, subtotal, unit_cost)
         SELECT $1, id, business_id, $4, $5, $6, COALESCE(cost_price, 0) FROM products WHERE id = $2 AND business_id = $3`,
        [returnRecord.id, ei.productId, businessId, ei.quantity, ei.unitPrice, ei.subtotal]
      );
      if (status === "approved" && controlsStock(actor.pos_type)) {
        await client.query(
          `UPDATE products SET stock = stock - $1, updated_at = NOW()
           WHERE id = $2 AND business_id = $3`,
          [ei.quantity, ei.productId, businessId]
        );
      }
    }

    result = await fetchReturnWithItems(client, returnRecord.id, businessId);
    approved = status === "approved";
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  if (approved) await recomputeDailyCut(getMexicoCityDate(), actor).catch((error) => console.error("[createReturn] recomputeDailyCut error:", error.message));
  return result;
}

async function approveReturn(returnId, actor) {
  const businessId = requireActorBusinessId(actor);

  if (!isManagerRole(actor?.role)) {
    throw new ApiError(403, "Only gerente, admin, or superusuario can approve returns");
  }

  const client = await pool.connect();
  let result;
  try {
    await client.query("BEGIN");

    const { rows: returnRows } = await client.query(
      `SELECT * FROM returns WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [returnId, businessId]
    );
    if (!returnRows[0]) throw new ApiError(404, "Return not found");
    if (returnRows[0].status !== "pending") {
      throw new ApiError(409, `Return is already '${returnRows[0].status}' and cannot be approved`);
    }

    await client.query(
      `UPDATE returns
       SET status = 'approved', authorized_by = $1, authorized_at = NOW()
       WHERE id = $2 AND business_id = $3`,
      [actor.id, returnId, businessId]
    );

    const { rows: itemRows } = await client.query(
      `SELECT * FROM return_items WHERE return_id = $1`,
      [returnId]
    );

    for (const item of itemRows) {
      // Las pendientes anteriores de Restaurante quedaron guardadas con restock = TRUE.
      if (item.restock && controlsStock(actor.pos_type)) {
        await client.query(
          `UPDATE products SET stock = stock + $1, updated_at = NOW()
           WHERE id = $2 AND business_id = $3`,
          [Number(item.quantity_returned), item.product_id, businessId]
        );
      }
    }

    const exItems = await client.query(
      `SELECT * FROM exchange_items WHERE return_id = $1`,
      [returnId]
    );
    for (const ei of controlsStock(actor.pos_type) ? exItems.rows : []) {
      await client.query(
        `UPDATE products SET stock = stock - $1, updated_at = NOW()
         WHERE id = $2 AND business_id = $3`,
        [ei.quantity, ei.product_id, businessId]
      );
    }

    result = await fetchReturnWithItems(client, returnId, businessId);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  await recomputeDailyCut(getMexicoCityDate(), actor).catch((error) => console.error("[approveReturn] recomputeDailyCut error:", error.message));
  return result;
}

async function rejectReturn(returnId, actor) {
  const businessId = requireActorBusinessId(actor);

  if (!isManagerRole(actor?.role)) {
    throw new ApiError(403, "Only gerente, admin, or superusuario can reject returns");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: returnRows } = await client.query(
      `SELECT * FROM returns WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [returnId, businessId]
    );
    if (!returnRows[0]) throw new ApiError(404, "Return not found");
    if (returnRows[0].status !== "pending") {
      throw new ApiError(409, `Return is already '${returnRows[0].status}' and cannot be rejected`);
    }

    const { rows: updatedRows } = await client.query(
      `UPDATE returns
       SET status = 'rejected', authorized_by = $1, authorized_at = NOW()
       WHERE id = $2 AND business_id = $3
       RETURNING *`,
      [actor.id, returnId, businessId]
    );

    const { rows: itemRows } = await client.query(
      `SELECT * FROM return_items WHERE return_id = $1 ORDER BY id ASC`,
      [returnId]
    );

    await client.query("COMMIT");
    return { ...mapReturnRow(updatedRows[0]), items: itemRows.map(mapReturnItemRow) };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getReturnsBySale(saleId, actor) {
  const businessId = requireActorBusinessId(actor);

  const { rows: returnRows } = await pool.query(
    `SELECT * FROM returns WHERE sale_id = $1 AND business_id = $2 ORDER BY created_at DESC`,
    [saleId, businessId]
  );

  if (returnRows.length === 0) return [];

  const returnIds = returnRows.map((r) => r.id);
  const { rows: itemRows } = await pool.query(
    `SELECT * FROM return_items WHERE return_id = ANY($1::int[]) ORDER BY return_id ASC, id ASC`,
    [returnIds]
  );

  const itemsByReturnId = new Map();
  for (const item of itemRows) {
    const list = itemsByReturnId.get(item.return_id) ?? [];
    list.push(mapReturnItemRow(item));
    itemsByReturnId.set(item.return_id, list);
  }

  const exchangeItemRows = returnIds.length > 0
    ? (await pool.query(
        `SELECT ei.*, p.name AS product_name, p.unidad_de_venta
         FROM exchange_items ei
         JOIN products p ON p.id = ei.product_id
         WHERE ei.return_id = ANY($1::int[])`,
        [returnIds]
      )).rows
    : [];

  const exchangeItemsByReturnId = new Map();
  for (const ei of exchangeItemRows) {
    if (!exchangeItemsByReturnId.has(ei.return_id)) {
      exchangeItemsByReturnId.set(ei.return_id, []);
    }
    exchangeItemsByReturnId.get(ei.return_id).push(ei);
  }

  return returnRows.map((r) => ({
    ...mapReturnRow(r),
    items: itemsByReturnId.get(r.id) ?? [],
    exchange_items: exchangeItemsByReturnId.get(r.id) ?? []
  }));
}

module.exports = {
  createReturn,
  approveReturn,
  rejectReturn,
  getReturnsBySale
};
