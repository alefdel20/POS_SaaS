const { createHash } = require("crypto");
const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const { getMexicoCityDate, getMexicoCityTime } = require("../utils/timezone");
const { recomputeDailyCut } = require("./dailyCutService");
const { saveAuditLog } = require("./auditLogService");

// Roles que sólo operan sus propias órdenes (mesero). El resto ve/opera todo el negocio.
function isWaiterScoped(role) {
  return role === "cajero";
}

// Lanza 403 si un cajero intenta operar una orden que no abrió.
function assertOrderOwnership(order, actorId, role) {
  if (isWaiterScoped(role) && order.opened_by !== actorId) {
    throw new ApiError(403, "No tienes permiso para operar esta orden");
  }
}

// Estado de la mesa segun su cuenta abierta mas reciente; NULL si no tiene.
const OPEN_ORDER_TABLE_STATUS_SQL = `(
  SELECT CASE o.status WHEN 'open' THEN 'occupied' ELSE 'bill_requested' END
  FROM restaurant_orders o
  WHERE o.business_id = t.business_id AND o.table_id = t.id AND o.status IN ('open', 'bill_requested')
  ORDER BY o.id DESC
  LIMIT 1)`;

// isBoolean() del controlador tambien deja pasar "false", 0 y "0", y Postgres los toma como FALSE.
function isTurnedOff(value) {
  return ["false", "0"].includes(String(value));
}

async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Bloquea las mesas antes de revisar: openOrder toma el mismo candado, asi no se abre una cuenta entre la revision y el cambio.
async function assertNoOpenOrders(client, businessId, { tableId = null, zoneId = null }) {
  const { rows: tables } = await client.query(
    `SELECT id FROM restaurant_tables
     WHERE business_id = $1 AND (id = $2 OR zone_id = $3)
     ORDER BY id
     FOR UPDATE`,
    [businessId, tableId, zoneId]
  );
  const { rows } = await client.query(
    `SELECT o.order_number, t.name AS table_name
     FROM restaurant_orders o
     JOIN restaurant_tables t ON t.id = o.table_id
     WHERE o.business_id = $1 AND o.table_id = ANY($2::int[]) AND o.status IN ('open', 'bill_requested')
     ORDER BY o.id
     LIMIT 1`,
    [businessId, tables.map((table) => table.id)]
  );
  if (rows[0]) {
    throw new ApiError(409, `La mesa ${rows[0].table_name} tiene una cuenta abierta (${rows[0].order_number}). Cóbrala o cancélala primero.`);
  }
}

// Al cerrar una cuenta: queda disponible salvo que todavia tenga otra abierta.
async function releaseTable(client, businessId, tableId) {
  await client.query(
    `UPDATE restaurant_tables t
     SET status = COALESCE(${OPEN_ORDER_TABLE_STATUS_SQL}, 'available'), updated_at = NOW()
     WHERE t.business_id = $1 AND t.id = $2`,
    [businessId, tableId]
  );
}

// ─── ZONES ───────────────────────────────────────────────────────────────────

async function getZones(businessId) {
  const { rows } = await pool.query(
    `SELECT z.*,
            COUNT(t.id) FILTER (WHERE t.is_active = TRUE) AS table_count
     FROM restaurant_zones z
     LEFT JOIN restaurant_tables t
       ON t.zone_id = z.id AND t.business_id = z.business_id
     WHERE z.business_id = $1 AND z.is_active = TRUE
     GROUP BY z.id
     ORDER BY z.sort_order ASC, z.name ASC`,
    [businessId]
  );
  return rows;
}

async function createZone(businessId, payload, actorId) {
  const { name, description = null, sort_order = 0 } = payload;
  const { rows } = await pool.query(
    `INSERT INTO restaurant_zones (business_id, name, description, sort_order, created_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [businessId, name, description, sort_order, actorId]
  );
  return rows[0];
}

async function updateZone(businessId, zoneId, payload, actorId) {
  const { name, description, sort_order, is_active } = payload;
  return withTransaction(async (client) => {
    if (isTurnedOff(is_active)) await assertNoOpenOrders(client, businessId, { zoneId });
    const { rows } = await client.query(
      `UPDATE restaurant_zones
       SET name        = COALESCE($3, name),
           description = COALESCE($4, description),
           sort_order  = COALESCE($5, sort_order),
           is_active   = COALESCE($6, is_active),
           updated_at  = NOW()
       WHERE business_id = $1 AND id = $2
       RETURNING *`,
      [
        businessId,
        zoneId,
        name       !== undefined ? name       : null,
        description !== undefined ? description : null,
        sort_order  !== undefined ? sort_order  : null,
        is_active   !== undefined ? is_active   : null
      ]
    );
    if (!rows.length) throw new ApiError(404, "Zone not found");
    return rows[0];
  });
}

async function deleteZone(businessId, zoneId) {
  const { rows: tables } = await pool.query(
    `SELECT id FROM restaurant_tables
     WHERE business_id = $1 AND zone_id = $2 AND is_active = TRUE
     LIMIT 1`,
    [businessId, zoneId]
  );
  if (tables.length) throw new ApiError(400, "Cannot delete a zone that has active tables");

  const { rows } = await pool.query(
    `UPDATE restaurant_zones
     SET is_active = FALSE, updated_at = NOW()
     WHERE business_id = $1 AND id = $2
     RETURNING id`,
    [businessId, zoneId]
  );
  if (!rows.length) throw new ApiError(404, "Zone not found");
  return { success: true };
}

// ─── TABLES ──────────────────────────────────────────────────────────────────

async function getTables(businessId, zoneId) {
  const params = [businessId];
  let zoneFilter = "";
  if (zoneId) {
    params.push(zoneId);
    zoneFilter = `AND t.zone_id = $${params.length}`;
  }

  const { rows } = await pool.query(
    `SELECT t.*,
            COALESCE(${OPEN_ORDER_TABLE_STATUS_SQL}, t.status) AS status,
            z.name AS zone_name,
            ro.id             AS current_order_id,
            ro.order_number   AS current_order_number,
            ro.diners_count   AS current_diners_count,
            ro.opened_at      AS current_order_opened_at,
            ro.total_amount   AS current_order_total
     FROM restaurant_tables t
     JOIN restaurant_zones z ON z.id = t.zone_id
     LEFT JOIN restaurant_orders ro
       ON ro.table_id = t.id
       AND ro.business_id = t.business_id
       AND ro.status IN ('open', 'bill_requested')
     WHERE t.business_id = $1 AND t.is_active = TRUE ${zoneFilter}
     ORDER BY z.sort_order ASC, t.name ASC`,
    params
  );
  return rows;
}

async function getTableMap(businessId, actorId = null, role = null) {
  const { rows: zones } = await pool.query(
    `SELECT * FROM restaurant_zones
     WHERE business_id = $1 AND is_active = TRUE
     ORDER BY sort_order ASC, name ASC`,
    [businessId]
  );

  // Cajero (mesero): sólo se le adjuntan las órdenes que él abrió; las mesas con
  // orden ajena aparecen como disponibles. Gerente/Admin/Superusuario ven todo.
  const params = [businessId];
  let openedByFilter = "";
  if (isWaiterScoped(role)) {
    params.push(actorId);
    openedByFilter = `AND ro.opened_by = $${params.length}`;
  }

  const { rows: tables } = await pool.query(
    `SELECT t.*,
            COALESCE(${OPEN_ORDER_TABLE_STATUS_SQL}, t.status) AS status,
            ro.id           AS current_order_id,
            ro.order_number AS current_order_number,
            ro.status       AS current_order_status,
            ro.total_amount AS current_order_total,
            ro.opened_at    AS current_order_opened_at
     FROM restaurant_tables t
     LEFT JOIN restaurant_orders ro
       ON ro.table_id = t.id
       AND ro.business_id = t.business_id
       AND ro.status IN ('open', 'bill_requested')
       ${openedByFilter}
     WHERE t.business_id = $1 AND (t.is_active = TRUE OR ro.id IS NOT NULL)
     ORDER BY t.name ASC`,
    params
  );

  const tablesByZone = {};
  for (const table of tables) {
    if (!tablesByZone[table.zone_id]) tablesByZone[table.zone_id] = [];
    tablesByZone[table.zone_id].push(table);
  }

  return zones.map((z) => ({ ...z, tables: tablesByZone[z.id] || [] }));
}

async function createTable(businessId, payload, actorId) {
  const { zone_id, name, capacity = 4, position_x = null, position_y = null } = payload;

  const { rows: zoneCheck } = await pool.query(
    `SELECT id FROM restaurant_zones
     WHERE business_id = $1 AND id = $2 AND is_active = TRUE`,
    [businessId, zone_id]
  );
  if (!zoneCheck.length) throw new ApiError(404, "Zone not found");

  const { rows } = await pool.query(
    `INSERT INTO restaurant_tables
       (business_id, zone_id, name, capacity, position_x, position_y, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [businessId, zone_id, name, capacity, position_x, position_y, actorId]
  );
  return rows[0];
}

async function updateTable(businessId, tableId, payload, actorId) {
  const { zone_id, name, capacity, position_x, position_y, is_active } = payload;
  return withTransaction(async (client) => {
    if (isTurnedOff(is_active)) await assertNoOpenOrders(client, businessId, { tableId });
    const { rows } = await client.query(
      `UPDATE restaurant_tables
       SET zone_id    = COALESCE($3, zone_id),
           name       = COALESCE($4, name),
           capacity   = COALESCE($5, capacity),
           position_x = COALESCE($6, position_x),
           position_y = COALESCE($7, position_y),
           is_active  = COALESCE($8, is_active),
           updated_at = NOW()
       WHERE business_id = $1 AND id = $2
       RETURNING *`,
      [
        businessId,
        tableId,
        zone_id    !== undefined ? zone_id    : null,
        name       !== undefined ? name       : null,
        capacity   !== undefined ? capacity   : null,
        position_x !== undefined ? position_x : null,
        position_y !== undefined ? position_y : null,
        is_active  !== undefined ? is_active  : null
      ]
    );
    if (!rows.length) throw new ApiError(404, "Table not found");
    return rows[0];
  });
}

const TABLE_STATUSES = ["available", "occupied", "bill_requested", "reserved", "cleaning"];

async function updateTableStatus(businessId, tableId, status) {
  if (!TABLE_STATUSES.includes(status)) throw new ApiError(400, "Invalid table status");

  return withTransaction(async (client) => {
    // Con cuenta abierta el estado lo llevan pedir la cuenta, cobrar y cancelar.
    if (!["occupied", "bill_requested"].includes(status)) await assertNoOpenOrders(client, businessId, { tableId });
    const { rows } = await client.query(
      `UPDATE restaurant_tables
       SET status = $3, updated_at = NOW()
       WHERE business_id = $1 AND id = $2
       RETURNING *`,
      [businessId, tableId, status]
    );
    if (!rows.length) throw new ApiError(404, "Table not found");
    return rows[0];
  });
}

// ─── ORDERS ──────────────────────────────────────────────────────────────────

async function getActiveOrders(businessId, actorId = null, role = null) {
  // Cajero (mesero): sólo sus propias órdenes. Gerente/Admin/Superusuario: todas.
  const params = [businessId];
  let openedByFilter = "";
  if (isWaiterScoped(role)) {
    params.push(actorId);
    openedByFilter = `AND o.opened_by = $${params.length}`;
  }

  const { rows } = await pool.query(
    `SELECT o.*,
            t.name AS table_name,
            z.name AS zone_name,
            COALESCE(
              json_agg(i ORDER BY i.created_at ASC) FILTER (WHERE i.id IS NOT NULL),
              '[]'
            ) AS items
     FROM restaurant_orders o
     JOIN restaurant_tables t ON t.id = o.table_id
     JOIN restaurant_zones z ON z.id = o.zone_id
     LEFT JOIN restaurant_order_items i
       ON i.order_id = o.id AND i.business_id = o.business_id
     WHERE o.business_id = $1 AND o.status IN ('open', 'bill_requested') ${openedByFilter}
     GROUP BY o.id, t.name, z.name
     ORDER BY o.opened_at ASC`,
    params
  );
  return rows;
}

async function getOrderByTable(businessId, tableId) {
  const { rows } = await pool.query(
    `SELECT o.*,
            t.name AS table_name,
            z.name AS zone_name,
            COALESCE(
              json_agg(i ORDER BY i.created_at ASC) FILTER (WHERE i.id IS NOT NULL),
              '[]'
            ) AS items
     FROM restaurant_orders o
     JOIN restaurant_tables t ON t.id = o.table_id
     JOIN restaurant_zones z ON z.id = o.zone_id
     LEFT JOIN restaurant_order_items i
       ON i.order_id = o.id AND i.business_id = o.business_id
     WHERE o.business_id = $1 AND o.table_id = $2 AND o.status IN ('open', 'bill_requested')
     GROUP BY o.id, t.name, z.name
     ORDER BY o.opened_at DESC
     LIMIT 1`,
    [businessId, tableId]
  );
  return rows[0] || null;
}

async function getOrderById(businessId, orderId) {
  const { rows } = await pool.query(
    `SELECT o.*,
            t.name AS table_name,
            z.name AS zone_name,
            COALESCE(
              json_agg(
                json_build_object(
                  'id', i.id,
                  'order_id', i.order_id,
                  'product_id', i.product_id,
                  'product_name', i.product_name,
                  'product_price', i.product_price,
                  'quantity', i.quantity,
                  'notes', i.notes,
                  'status', i.status,
                  'sent_to_kitchen_at', i.sent_to_kitchen_at,
                  'prepared_at', i.prepared_at,
                  'served_at', i.served_at,
                  'created_at', i.created_at,
                  'modifiers', COALESCE(
                    (SELECT json_agg(json_build_object('name', oim.name, 'price_delta', oim.price_delta))
                     FROM restaurant_order_item_modifiers oim WHERE oim.order_item_id = i.id),
                    '[]'::json
                  )
                ) ORDER BY i.created_at ASC
              ) FILTER (WHERE i.id IS NOT NULL),
              '[]'
            ) AS items,
            -- Subconsulta y no JOIN: unir platillos con pagos repetia cada platillo por cada pago.
            COALESCE(
              (SELECT json_agg(json_build_object(
                 'id', p.id, 'business_id', p.business_id, 'order_id', p.order_id, 'payment_method', p.payment_method,
                 'amount', p.amount, 'tip_amount', p.tip_amount, 'diner_number', p.diner_number, 'notes', p.notes,
                 'created_by', p.created_by, 'created_at', p.created_at, 'sale_id', p.sale_id,
                 'paid_at', to_char(p.created_at, 'HH24:MI')
               ) ORDER BY p.created_at ASC, p.id ASC)
               FROM restaurant_payments p WHERE p.order_id = o.id AND p.business_id = o.business_id),
              '[]'
            ) AS payments
     FROM restaurant_orders o
     JOIN restaurant_tables t ON t.id = o.table_id
     JOIN restaurant_zones z ON z.id = o.zone_id
     LEFT JOIN restaurant_order_items i
       ON i.order_id = o.id AND i.business_id = o.business_id
     WHERE o.business_id = $1 AND o.id = $2
     GROUP BY o.id, t.name, z.name`,
    [businessId, orderId]
  );
  if (!rows.length) throw new ApiError(404, "Order not found");
  return rows[0];
}

async function _generateOrderNumber(client, businessId) {
  const today = getMexicoCityDate(new Date());
  const datePart = today.replace(/-/g, "");
  const { rows } = await client.query(
    `SELECT COUNT(*) AS cnt
     FROM restaurant_orders
     WHERE business_id = $1 AND opened_at::date = $2::date`,
    [businessId, today]
  );
  const seq = String(Number(rows[0].cnt) + 1).padStart(4, "0");
  return `REST-${datePart}-${seq}`;
}

async function openOrder(businessId, tableId, payload, actorId) {
  const { diners_count = 1, notes = null } = payload;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: tableRows } = await client.query(
      `SELECT * FROM restaurant_tables
       WHERE business_id = $1 AND id = $2 AND is_active = TRUE
       FOR UPDATE`,
      [businessId, tableId]
    );
    if (!tableRows.length) throw new ApiError(404, "Table not found");

    const table = tableRows[0];
    await assertNoOpenOrders(client, businessId, { tableId });
    if (table.status !== "available") {
      throw new ApiError(400, `Table is not available (current status: ${table.status})`);
    }

    const orderNumber = await _generateOrderNumber(client, businessId);

    const { rows: orderRows } = await client.query(
      `INSERT INTO restaurant_orders
         (business_id, table_id, zone_id, order_number, diners_count, notes, opened_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [businessId, tableId, table.zone_id, orderNumber, diners_count, notes, actorId]
    );

    await client.query(
      `UPDATE restaurant_tables
       SET status = 'occupied', updated_at = NOW()
       WHERE business_id = $1 AND id = $2`,
      [businessId, tableId]
    );

    await client.query("COMMIT");
    return orderRows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function addItemsToOrder(businessId, orderId, items, actorId, role = null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Con candado: no entra un platillo mientras se pide la cuenta, se cobra o se cancela la orden.
    const { rows: orderCheck } = await client.query(
      `SELECT id, opened_by FROM restaurant_orders
       WHERE business_id = $1 AND id = $2 AND status = 'open'
       FOR UPDATE`,
      [businessId, orderId]
    );
    if (!orderCheck.length) throw new ApiError(404, "Open order not found");
    assertOrderOwnership(orderCheck[0], actorId, role);

    const inserted = [];
    for (const item of items) {
      // Price, name and modifier deltas come from the catalog, never from the client.
      const { rows: productRows } = await client.query(
        `SELECT id, name, price FROM products
         WHERE business_id = $1 AND id = $2 AND is_active = TRUE AND status = 'activo'`,
        [businessId, Number(item.product_id)]
      );
      if (!productRows.length) throw new ApiError(404, "Product not found");
      const product = productRows[0];

      const modifierIds = (Array.isArray(item.modifiers) ? item.modifiers : []).map((m) => Number(m.id));
      const { rows: modifiers } = modifierIds.length
        ? await client.query(
            `SELECT id, name, price_delta FROM restaurant_modifiers
             WHERE business_id = $1 AND is_active = TRUE AND id = ANY($2::int[])`,
            [businessId, modifierIds]
          )
        : { rows: [] };
      if (modifiers.length !== new Set(modifierIds).size) throw new ApiError(404, "Modifier not found");
      const modifiersDelta = modifiers.reduce(
        (sum, m) => sum + parseFloat(m.price_delta || 0), 0
      );
      const finalPrice = parseFloat(product.price) + modifiersDelta;

      const { rows } = await client.query(
        `INSERT INTO restaurant_order_items
           (business_id, order_id, product_id, product_name, product_price, quantity, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          businessId,
          orderId,
          product.id,
          product.name,
          finalPrice,
          item.quantity || 1,
          item.notes || null,
          actorId
        ]
      );

      const insertedItem = rows[0];

      if (modifiers.length > 0) {
        for (const mod of modifiers) {
          await client.query(
            `INSERT INTO restaurant_order_item_modifiers
               (order_item_id, modifier_id, name, price_delta)
             VALUES ($1, $2, $3, $4)`,
            [insertedItem.id, mod.id, mod.name, mod.price_delta]
          );
        }
      }

      inserted.push(insertedItem);
    }

    await client.query("COMMIT");
    return inserted;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function sendItemsToKitchen(businessId, orderId, itemIds, actorId, role) {
  const { rows: orderCheck } = await pool.query(
    `SELECT id, opened_by FROM restaurant_orders
     WHERE business_id = $1 AND id = $2 AND status = 'open'`,
    [businessId, orderId]
  );
  if (!orderCheck.length) throw new ApiError(404, "Open order not found");
  assertOrderOwnership(orderCheck[0], actorId, role);

  let queryText;
  let params;

  if (itemIds && itemIds.length > 0) {
    queryText = `UPDATE restaurant_order_items
                 SET status = 'sent', sent_to_kitchen_at = NOW(), updated_at = NOW()
                 WHERE business_id = $1 AND order_id = $2
                   AND id = ANY($3::int[]) AND status = 'pending'
                 RETURNING *`;
    params = [businessId, orderId, itemIds];
  } else {
    queryText = `UPDATE restaurant_order_items
                 SET status = 'sent', sent_to_kitchen_at = NOW(), updated_at = NOW()
                 WHERE business_id = $1 AND order_id = $2 AND status = 'pending'
                 RETURNING *`;
    params = [businessId, orderId];
  }

  const { rows } = await pool.query(queryText, params);
  return rows;
}

const ITEM_STATUSES = ["pending", "sent", "preparing", "ready", "served", "cancelled"];

async function updateItemStatus(businessId, orderId, itemId, status, actorId, role) {
  if (!ITEM_STATUSES.includes(status)) throw new ApiError(400, "Invalid item status");

  let extraSets = "";
  if (status === "ready")  extraSets += ", prepared_at = NOW()";
  if (status === "served") extraSets += ", served_at = NOW()";

  return withTransaction(async (client) => {
    // Mismo candado que los cobros: el total no cambia mientras se registra un pago.
    const { rows: orders } = await client.query(
      `SELECT id, opened_by, status FROM restaurant_orders
       WHERE business_id = $1 AND id = $2
       FOR UPDATE`,
      [businessId, orderId]
    );
    if (!orders[0]) throw new ApiError(404, "Order not found");
    assertOrderOwnership(orders[0], actorId, role);

    const { rows: items } = await client.query(
      `SELECT * FROM restaurant_order_items
       WHERE business_id = $1 AND order_id = $2 AND id = $3
       FOR UPDATE`,
      [businessId, orderId, itemId]
    );
    const item = items[0];
    if (!item) throw new ApiError(404, "Order item not found");
    if (item.status === "cancelled") {
      if (status === "cancelled") return item;
      throw new ApiError(409, "El platillo ya fue cancelado. Agrégalo de nuevo.");
    }

    if (status === "cancelled") {
      if (!["open", "bill_requested"].includes(orders[0].status)) throw new ApiError(409, "La cuenta ya está cerrada");
      const { rows: sums } = await client.query(
        `SELECT (SELECT COALESCE(SUM(product_price * quantity), 0) FROM restaurant_order_items
                 WHERE business_id = $1 AND order_id = $2 AND status != 'cancelled' AND id <> $3) AS remaining,
                (SELECT COALESCE(SUM(amount), 0) FROM restaurant_payments
                 WHERE business_id = $1 AND order_id = $2) AS paid`,
        [businessId, orderId, itemId]
      );
      const paid = Number(sums[0].paid);
      if (paid > Number(sums[0].remaining) + 0.005) {
        throw new ApiError(409, `Ya hay $${paid.toFixed(2)} pagados y la cuenta quedaría por debajo. Cóbrala completa y registra la devolución del platillo.`);
      }
    }

    const { rows } = await client.query(
      `UPDATE restaurant_order_items
       SET status = $3, updated_at = NOW()${extraSets}
       WHERE business_id = $1 AND id = $2
       RETURNING *`,
      [businessId, itemId, status]
    );
    if (status === "cancelled") {
      await saveAuditLog({
        business_id: businessId,
        usuario_id: actorId,
        modulo: "restaurant",
        accion: "cancel_order_item",
        entidad_tipo: "restaurant_order_item",
        entidad_id: itemId,
        detalle_anterior: { status: item.status },
        detalle_nuevo: { status, order_id: orderId, product_name: item.product_name, product_price: item.product_price, quantity: item.quantity }
      }, { client });
    }
    return rows[0];
  });
}

async function requestBill(businessId, orderId, actorId, role = null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: ownerRows } = await client.query(
      `SELECT opened_by FROM restaurant_orders
       WHERE business_id = $1 AND id = $2 AND status = 'open'
       FOR UPDATE`,
      [businessId, orderId]
    );
    if (!ownerRows.length) throw new ApiError(404, "Open order not found");
    assertOrderOwnership(ownerRows[0], actorId, role);

    const { rows: pendingRows } = await client.query(
      `SELECT COUNT(*) AS cnt
       FROM restaurant_order_items
       WHERE business_id = $1 AND order_id = $2 AND status = 'pending'`,
      [businessId, orderId]
    );
    if (Number(pendingRows[0].cnt) > 0) {
      throw new ApiError(400, "Hay productos pendientes de enviar a cocina. Envíalos antes de pedir la cuenta.");
    }

    const { rows: orderRows } = await client.query(
      `UPDATE restaurant_orders
       SET status = 'bill_requested', updated_at = NOW()
       WHERE business_id = $1 AND id = $2 AND status = 'open'
       RETURNING *`,
      [businessId, orderId]
    );
    if (!orderRows.length) throw new ApiError(404, "Open order not found");

    await client.query(
      `UPDATE restaurant_tables
       SET status = 'bill_requested', updated_at = NOW()
       WHERE business_id = $1 AND id = $2`,
      [businessId, orderRows[0].table_id]
    );

    await client.query("COMMIT");
    return orderRows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Identifica "el mismo pago": cuenta, montos, metodos y propinas.
function buildPaymentFingerprint(orderId, payments) {
  return createHash("sha256").update(JSON.stringify([
    Number(orderId),
    payments.map((payment) => [payment.payment_method, Number(payment.amount), Number(payment.tip_amount || 0)])
  ])).digest("hex");
}

// Pago ya registrado con esta llave, o null. Llamar con la cuenta bloqueada (FOR UPDATE):
// asi dos peticiones simultaneas con la misma llave pasan una por una.
async function findPaymentByIdempotencyKey(client, businessId, key, fingerprint) {
  const { rows } = await client.query(
    `SELECT id, order_id, payment_method, amount, tip_amount, sale_id, idempotency_hash, to_char(created_at, 'HH24:MI') AS paid_at
     FROM restaurant_payments WHERE business_id = $1 AND idempotency_key = $2`,
    [businessId, key]
  );
  if (!rows[0]) return null;
  const { idempotency_hash: savedFingerprint, ...payment } = rows[0];
  if (savedFingerprint !== fingerprint) {
    throw new ApiError(409, "Este pago ya se registró con otros datos", { code: "PAYMENT_KEY_CONFLICT", payment });
  }
  return payment;
}

// Unica salida de una cuenta en $0 (vacia, todo cancelado o solo cortesias): el cobro exige monto mayor a cero.
async function cancelOrder(businessId, orderId, actorId, role) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      `SELECT * FROM restaurant_orders
       WHERE business_id = $1 AND id = $2 AND status IN ('open', 'bill_requested')
       FOR UPDATE`,
      [businessId, orderId]
    );
    const order = orderRows[0];
    if (!order) throw new ApiError(404, "Orden no encontrada");
    assertOrderOwnership(order, actorId, role);

    const { rows: totals } = await client.query(
      `SELECT (SELECT COALESCE(SUM(product_price * quantity), 0) FROM restaurant_order_items
               WHERE business_id = $1 AND order_id = $2 AND status != 'cancelled') AS total,
              (SELECT COUNT(*) FROM restaurant_payments
               WHERE business_id = $1 AND order_id = $2) AS payments`,
      [businessId, orderId]
    );
    if (Number(totals[0].total) > 0) throw new ApiError(400, "No se puede cancelar una orden con productos por cobrar");
    if (Number(totals[0].payments) > 0) throw new ApiError(409, "La orden ya tiene pagos registrados y no se puede cancelar");

    await client.query(
      `UPDATE restaurant_order_items SET status = 'cancelled', updated_at = NOW()
       WHERE business_id = $1 AND order_id = $2 AND status != 'cancelled'`,
      [businessId, orderId]
    );
    // Se conserva la orden: borrarla repetia su folio en la siguiente.
    await client.query(
      `UPDATE restaurant_orders
       SET status = 'cancelled', closed_at = NOW(), closed_by = $3, total_amount = 0, updated_at = NOW()
       WHERE business_id = $1 AND id = $2`,
      [businessId, orderId, actorId]
    );
    await releaseTable(client, businessId, order.table_id);
    await client.query("COMMIT");
    return order.table_id;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function closeOrder(businessId, orderId, payments, actorId, role, actor, idempotencyKey = null) {
  const fingerprint = idempotencyKey ? buildPaymentFingerprint(orderId, payments) : null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: orderRows } = await client.query(
      `SELECT * FROM restaurant_orders
       WHERE business_id = $1 AND id = $2
       FOR UPDATE`,
      [businessId, orderId]
    );
    const order = orderRows[0];
    if (!order) throw new ApiError(404, "Active order not found");
    assertOrderOwnership(order, actorId, role);

    // Antes de revisar el estado: el primer intento ya pudo cerrar la cuenta.
    const original = idempotencyKey && await findPaymentByIdempotencyKey(client, businessId, idempotencyKey, fingerprint);
    if (original) {
      await client.query("COMMIT");
      return { ...order, sale_id: original.sale_id, replayed: true, payment: original };
    }
    if (!["open", "bill_requested"].includes(order.status)) throw new ApiError(404, "Active order not found");

    const { rows: totals } = await client.query(
      `SELECT COALESCE(SUM(product_price * quantity), 0) AS total
       FROM restaurant_order_items
       WHERE business_id = $1 AND order_id = $2 AND status != 'cancelled'`,
      [businessId, orderId]
    );
    const orderTotal = Number(totals[0].total);

    // Earlier partial (split) payments of this order count too.
    const { rows: priorRows } = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS paid,
              COALESCE(SUM(amount) FILTER (WHERE payment_method <> 'cash'), 0) AS non_cash,
              (ARRAY_AGG(payment_method ORDER BY id DESC))[1] AS last_method
       FROM restaurant_payments WHERE business_id = $1 AND order_id = $2`,
      [businessId, orderId]
    );
    // Sin pagos nuevos solo se cierra una cuenta que los pagos parciales ya cubrieron.
    if (!payments.length && !priorRows[0].last_method) throw new ApiError(400, "La cuenta no tiene pagos registrados");
    const paymentsTotal = Number(priorRows[0].paid) + payments.reduce((sum, p) => sum + Number(p.amount), 0);
    // Card/transfer are charged exactly; only cash may exceed (change), so the cut can take cash = total - non-cash.
    const nonCashTotal = Number(priorRows[0].non_cash) + payments
      .filter((p) => p.payment_method !== "cash")
      .reduce((sum, p) => sum + Number(p.amount), 0);
    if (nonCashTotal > orderTotal + 0.005) {
      throw new ApiError(400, "Los pagos con tarjeta o transferencia no pueden exceder el total de la cuenta");
    }
    // Tolerancia de medio centavo: sumar pagos parciales deja residuos (10.1 + 20.2 < 30.3).
    if (paymentsTotal < orderTotal - 0.005) {
      throw new ApiError(
        400,
        `Payment total (${paymentsTotal.toFixed(2)}) is less than order total (${orderTotal.toFixed(2)})`
      );
    }

    // La llave es del cobro completo y es unica: va solo en su primer pago.
    for (const [index, payment] of payments.entries()) {
      await client.query(
        `INSERT INTO restaurant_payments
           (business_id, order_id, payment_method, amount, tip_amount, diner_number, notes, created_by, idempotency_key, idempotency_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          businessId,
          orderId,
          payment.payment_method,
          payment.amount,
          payment.tip_amount || 0,
          payment.diner_number || null,
          payment.notes || null,
          actorId,
          index === 0 ? idempotencyKey : null,
          index === 0 ? fingerprint : null
        ]
      );
    }

    const { rows: closedRows } = await client.query(
      `UPDATE restaurant_orders
       SET status       = 'paid',
           closed_at    = NOW(),
           closed_by    = $3,
           total_amount = $4,
           updated_at   = NOW()
       WHERE business_id = $1 AND id = $2
       RETURNING *`,
      [businessId, orderId, actorId, orderTotal]
    );

    await releaseTable(client, businessId, order.table_id);

    // ── Registrar en sales para historial y corte diario ──
    const saleDate = getMexicoCityDate();
    const saleTime = getMexicoCityTime();
    const primaryPayment = payments[0] || { payment_method: priorRows[0].last_method };

    const { rows: saleRows } = await client.query(
      `INSERT INTO sales (
         user_id, business_id, payment_method, sale_type,
         subtotal, total, total_cost,
         customer_name, customer_phone,
         initial_payment, balance_due,
         notes, sale_date, sale_time, created_at,
         status, branch_id
       )
       VALUES ($1, $2, $3, 'ticket', $4, $4, 0,
               NULL, NULL, $4, 0,
               $5, $6, $7, CURRENT_TIMESTAMP,
               'completed', NULL)
       RETURNING *`,
      [
        actorId,
        businessId,
        primaryPayment.payment_method,
        orderTotal,
        `Mesa: ${order.table_id} | Comanda: ${order.order_number}`,
        saleDate,
        saleTime
      ]
    );
    const saleId = saleRows[0].id;

    await client.query(
      `UPDATE restaurant_payments SET sale_id = $3 WHERE business_id = $1 AND order_id = $2`,
      [businessId, orderId, saleId]
    );

    // ── Insertar sale_items desde los ítems de la comanda ──
    const { rows: orderItems } = await client.query(
      `SELECT product_name, product_price, quantity, product_id
       FROM restaurant_order_items
       WHERE business_id = $1 AND order_id = $2 AND status != 'cancelled'`,
      [businessId, orderId]
    );

    for (const item of orderItems) {
      await client.query(
        `INSERT INTO sale_items
           (sale_id, product_id, business_id, quantity, unit_price, unit_cost, subtotal, product_name_snapshot)
         VALUES ($1, $2, $3, $4, $5, 0, $6, $7)`,
        [
          saleId,
          item.product_id || null,
          businessId,
          item.quantity,
          item.product_price,
          item.product_price * item.quantity,
          item.product_name
        ]
      );
    }

    await client.query("COMMIT");

    // Recompute corte diario en background — no bloquea la respuesta
    recomputeDailyCut(saleDate, actor ?? { business_id: businessId }).catch(err =>
      console.error("[closeOrder] recomputeDailyCut error:", err.message)
    );

    return { ...closedRows[0], sale_id: saleId };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// ─── KDS ─────────────────────────────────────────────────────────────────────

async function getKitchenDisplay(businessId) {
  const { rows } = await pool.query(
    `SELECT o.id           AS order_id,
            o.order_number,
            o.diners_count,
            o.opened_at,
            o.notes        AS order_notes,
            t.name         AS table_name,
            z.name         AS zone_name,
            json_agg(
              json_build_object(
                'id',                 i.id,
                'order_id',           i.order_id,
                'product_name',       i.product_name,
                'quantity',           i.quantity,
                'notes',              i.notes,
                'status',             i.status,
                'sent_to_kitchen_at', i.sent_to_kitchen_at,
                'table_name',         t.name,
                'table_id',           o.table_id,
                'modifiers', COALESCE(
                  (SELECT json_agg(json_build_object('name', oim.name, 'price_delta', oim.price_delta))
                   FROM restaurant_order_item_modifiers oim WHERE oim.order_item_id = i.id),
                  '[]'::json
                )
              ) ORDER BY i.sent_to_kitchen_at ASC NULLS LAST
            ) AS items
     FROM restaurant_order_items i
     JOIN restaurant_orders o
       ON o.id = i.order_id AND o.business_id = i.business_id
     JOIN restaurant_tables t ON t.id = o.table_id
     JOIN restaurant_zones z ON z.id = o.zone_id
     WHERE i.business_id = $1 AND i.status IN ('sent', 'preparing')
     GROUP BY o.id, o.order_number, o.diners_count, o.opened_at, o.notes, t.name, z.name
     ORDER BY o.opened_at ASC`,
    [businessId]
  );
  return rows;
}

async function markItemPrepared(businessId, itemId) {
  const { rows } = await pool.query(
    `UPDATE restaurant_order_items
     SET status = 'ready', prepared_at = NOW(), updated_at = NOW()
     WHERE business_id = $1 AND id = $2 AND status IN ('sent', 'preparing')
     RETURNING *`,
    [businessId, itemId]
  );
  if (!rows.length) throw new ApiError(404, "Item not found or not in a preparable state");
  return rows[0];
}

module.exports = {
  getZones,
  createZone,
  updateZone,
  deleteZone,
  getTables,
  getTableMap,
  createTable,
  updateTable,
  updateTableStatus,
  getActiveOrders,
  getOrderByTable,
  getOrderById,
  openOrder,
  addItemsToOrder,
  sendItemsToKitchen,
  updateItemStatus,
  requestBill,
  closeOrder,
  cancelOrder,
  releaseTable,
  assertOrderOwnership,
  buildPaymentFingerprint,
  findPaymentByIdempotencyKey,
  getKitchenDisplay,
  markItemPrepared,
};
