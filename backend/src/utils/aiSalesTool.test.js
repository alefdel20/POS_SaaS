// AI chat getSalesByPeriod tool (aiFunctions.js) and the sales rules of the
// system prompt (aiContextBuilder.js). No database: pool.query is mocked and
// returns daily-cut rows shaped like dailyCutService.listRealizedDailyCuts.
//
// Run with: node --test src/utils/aiSalesTool.test.js   (from backend/)
const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../db/pool");
const { executeTool } = require("./aiFunctions");
const { getBusinessContext, buildSystemPrompt } = require("./aiContextBuilder");

const ADMIN = { id: 42, business_id: 7, role: "admin" };
const KIT_NOTE = "No incluye piezas vendidas dentro de kits o combos.";

// Two cut days that add up to the April 2026 report: 15 sales, $637 collected,
// $269 of it credit payments (inside cash), $299 sold on credit still pending.
// Each day: total_day = cash + card + transfer + down payment (enganche).
const APRIL_ROWS = [
  { cut_date: "2026-04-20", total_day: "237", cash_total: "237", card_total: "0", transfer_total: "0", credit_collected: "169", credit_generated: "149", ticket_count: "12", invoice_count: "0" },
  { cut_date: "2026-04-03", total_day: "400", cash_total: "300", card_total: "50", transfer_total: "0", credit_collected: "100", credit_generated: "150", ticket_count: "2", invoice_count: "1" }
];

function mockPool(rows) {
  const queries = [];
  pool.query = async (sql, params) => {
    queries.push({ sql, params });
    return { rows };
  };
  return queries;
}

test("getSalesByPeriod: resumen_texto y campos autoexplicativos que suman al total", async () => {
  const queries = mockPool(APRIL_ROWS);
  const result = await executeTool("getSalesByPeriod", { month: 4, year: 2026 }, 7, ADMIN.id, ADMIN);

  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].params, [7, "2026-04-01", "2026-04-30"]);

  assert.equal(result.numero_de_ventas, 15);
  assert.equal(result.total_cobrado_en_el_periodo, 637);
  assert.deepEqual(result.total_se_compone_de, {
    cobrado_por_ventas_del_periodo: 368,
    abonos_cobrados_a_ventas_a_credito: 269
  });
  assert.deepEqual(result.total_cobrado_por_metodo, {
    efectivo: 537,
    tarjeta: 50,
    transferencia: 0,
    enganches_de_ventas_a_credito: 50
  });
  const byMethod = Object.values(result.total_cobrado_por_metodo).reduce((a, b) => a + b, 0);
  assert.equal(byMethod, result.total_cobrado_en_el_periodo);
  assert.equal(result.ventas_a_credito_pendientes_no_incluidas_en_total, 299);

  assert.equal(
    result.resumen_texto,
    "Del 2026-04-01 al 2026-04-30: 15 venta(s), total cobrado $637.00 MXN (regla del Corte Diario), " +
    "de los cuales $269.00 MXN son abonos cobrados a ventas a crédito (del periodo o anteriores) y $368.00 MXN corresponde a las ventas del periodo. " +
    "Además se vendieron $299.00 MXN a crédito que quedaron pendientes de cobro al momento de la venta; esa cantidad NO está incluida en el total."
  );
  assert.deepEqual(result.detalle_por_dia, [
    { fecha: "2026-04-20", numero_de_ventas: 12, total_cobrado: 237 },
    { fecha: "2026-04-03", numero_de_ventas: 3, total_cobrado: 400 }
  ]);

  // Old ambiguous names are gone.
  for (const key of ["total_day", "sales_count", "payment_breakdown", "credit_generated", "credit_collected"]) {
    assert.equal(key in result, false, key);
  }
});

test("getSalesByPeriod: un día sin movimientos dice 0 ventas y $0.00 sin frases de crédito", async () => {
  mockPool([]);
  const result = await executeTool("getSalesByPeriod", { date: "2026-10-18" }, 7, ADMIN.id, ADMIN);

  assert.equal(result.numero_de_ventas, 0);
  assert.equal(result.total_cobrado_en_el_periodo, 0);
  assert.equal(result.resumen_texto, "El 2026-10-18: 0 venta(s), total cobrado $0.00 MXN (regla del Corte Diario).");
  assert.ok(Object.values(result.total_cobrado_por_metodo).every((v) => Object.is(v, 0)));
});

test("getBusinessContext ya no consulta cifras de ventas por fecha", async () => {
  const queries = mockPool([{ count: 0, revenue: 0 }]);
  const context = await getBusinessContext(7, null);

  for (const key of ["salesSummary", "weeklySales", "monthlySummary"]) {
    assert.equal(key in context, false, key);
  }
  assert.ok(queries.every((q) => !/COUNT\(\*\) AS count/.test(q.sql)));
  assert.ok(queries.every((q) => q.params[0] === 7));
});

// Monday 2026-10-19, 10:00 in Mexico City (UTC-6).
const MONDAY_MORNING = new Date("2026-10-19T16:00:00Z");

test("buildSystemPrompt: getSalesByPeriod obligatorio para hoy y ayer, sin cifras de ventas en el contexto", () => {
  const prompt = buildSystemPrompt(
    { role: "admin" },
    { topSellersToday: [{ name: "Croquetas", qty: 3 }] },
    MONDAY_MORNING
  );
  const lines = prompt.split("\n");

  assert.doesNotMatch(prompt, /HISTORIAL DE VENTAS/);
  assert.doesNotMatch(prompt, /Hoy se han registrado/);
  assert.doesNotMatch(prompt, /Últimos 7 días/);
  assert.doesNotMatch(prompt, /Mes actual:/);
  assert.match(prompt, /Más vendidos hoy, solo por unidades \(no usar para responder ventas por fecha\): Croquetas \(3 uds\)\./);

  const rule = lines.findIndex((line) => line.startsWith("- VENTAS:"));
  assert.ok(rule > 0);
  assert.match(lines[rule], /incluidos hoy \(2026-10-19\) y ayer \(2026-10-18\), DEBE llamar a una herramienta antes de responder/);
  assert.match(lines[rule], /dinero y número de ventas .* -> getSalesByPeriod/);
  assert.match(lines[rule], /unidades vendidas de un producto .* -> getProductSales, con el nombre en singular/);
  assert.match(lines[rule], /ranking o producto más vendido -> getTopProducts/);
  assert.match(lines[rule], /"Del viernes pasado a la fecha" es de ese viernes a hoy, ambos incluidos/);
  assert.doesNotMatch(prompt, /usa siempre getSalesByPeriod/);
  assert.match(lines[rule], /nunca respondas una cifra de ventas, ni "0 ventas", sin haber llamado la herramienta/);
  assert.match(lines[rule + 1], /reporta numero_de_ventas y total_cobrado_en_el_periodo tal cual vienen\. NO calcules, sumes, restes ni infieras desgloses/);

  const contextRule = lines.find((line) => line.includes("usa el contexto anterior"));
  assert.equal(contextRule, "- Si el usuario pregunta sobre inventario, clientes, proveedores o gastos, usa el contexto anterior; para cifras de ventas usa la herramienta que indica la regla VENTAS.");
});

test("buildSystemPrompt: lista los 7 días anteriores con su día de la semana", () => {
  const lines = buildSystemPrompt({ role: "admin" }, {}, MONDAY_MORNING).split("\n");
  const start = lines.findIndex((line) => line.startsWith("7 días anteriores"));
  assert.ok(start > 0);
  assert.deepEqual(lines.slice(start + 1, start + 8), [
    "  domingo 2026-10-18 (ayer)",
    "  sábado 2026-10-17",
    "  viernes 2026-10-16",
    "  jueves 2026-10-15",
    "  miércoles 2026-10-14",
    "  martes 2026-10-13",
    "  lunes 2026-10-12"
  ]);
});

// ---- getProductSales / getTopProducts ----

test("getProductSales: filtra por negocio, excluye canceladas y kits, rango de fechas incluido", async () => {
  const queries = mockPool([{ name: "Coca-Cola 600 ml", unit: "pieza", quantity: "12" }]);
  const result = await executeTool("getProductSales", { product_name: "Coca", start_date: "2026-10-16", end_date: "2026-10-19" }, 7, ADMIN.id, ADMIN);

  assert.equal(queries.length, 1);
  const { sql, params } = queries[0];
  assert.deepEqual(params, [7, "2026-10-16", "2026-10-19", "%coca%"]);
  assert.match(sql, /si\.business_id = \$1/);
  assert.match(sql, /JOIN sales s ON s\.id = si\.sale_id AND s\.business_id = si\.business_id/);
  assert.match(sql, /LEFT JOIN products p ON p\.id = si\.product_id AND p\.business_id = si\.business_id/);
  assert.match(sql, /s\.sale_date BETWEEN \$2 AND \$3/);
  assert.match(sql, /COALESCE\(s\.status, 'completed'\) <> 'cancelled'/);
  assert.match(sql, /si\.kit_id IS NULL/);
  assert.match(sql, /COALESCE\(p\.name, NULLIF\(si\.product_name_snapshot, ''\)\) ILIKE \$4/);

  assert.equal(result.fecha_inicio, "2026-10-16");
  assert.equal(result.fecha_fin, "2026-10-19");
  assert.deepEqual(result.total_por_unidad, { pieza: 12 });
  assert.equal(
    result.resumen_texto,
    "Del 2026-10-16 al 2026-10-19 se vendieron 12 piezas de productos cuyo nombre contiene \"coca\" (sin contar canceladas). Detalle: Coca-Cola 600 ml: 12 piezas. " + KIT_NOTE
  );
});

test("getProductSales: aislamiento por business_id (usa el del actor, no uno de los argumentos)", async () => {
  const queries = mockPool([]);
  await executeTool("getProductSales", { product_name: "coca", business_id: 99, date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  assert.equal(queries[0].params[0], 7);
  assert.ok(!queries[0].params.includes(99));
});

test("getProductSales: varias presentaciones suman en la misma unidad y se da la cifra de cada una", async () => {
  mockPool([
    { name: "Coca-Cola 600 ml", unit: "pieza", quantity: "10" },
    { name: "Coca-Cola 2 L", unit: "pieza", quantity: "4" },
    { name: "Coca-Cola Light 355 ml", unit: "pieza", quantity: "1" }
  ]);
  const result = await executeTool("getProductSales", { product_name: "coca", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);

  assert.deepEqual(result.total_por_unidad, { pieza: 15 });
  assert.equal(result.detalle_por_presentacion.length, 3);
  assert.equal(
    result.resumen_texto,
    "\"coca\" coincide con 3 productos distintos. Cifra por producto: Coca-Cola 600 ml: 10 piezas; Coca-Cola 2 L: 4 piezas; Coca-Cola Light 355 ml: 1 pieza. " +
    "El 2026-10-19 se vendieron 15 piezas en total entre los 3 productos (sin contar canceladas). " + KIT_NOTE
  );
});

test("getProductSales: unidades mixtas nunca se suman entre sí", async () => {
  mockPool([
    { name: "Queso Oaxaca", unit: "kg", quantity: "2.5" },
    { name: "Queso Oaxaca", unit: "kg", quantity: "0.25" },
    { name: "Queso panela pieza", unit: "pieza", quantity: "3" }
  ]);
  const result = await executeTool("getProductSales", { product_name: "queso", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);

  assert.deepEqual(result.total_por_unidad, { kg: 2.75, pieza: 3 });
  assert.match(result.resumen_texto, /se vendieron 2\.75 kg y 3 piezas en total entre los 2 productos/);
});

test("getProductSales: sin coincidencias dice qué nombre se buscó", async () => {
  mockPool([]);
  const result = await executeTool("getProductSales", { product_name: "  Pepsi   Light ", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  assert.equal(result.nombre_buscado, "pepsi light");
  assert.deepEqual(result.total_por_unidad, {});
  assert.equal(
    result.resumen_texto,
    "El 2026-10-19 no hay ventas (sin contar canceladas) de productos cuyo nombre contenga \"pepsi light\". Si en el catálogo tiene otro nombre, pregunta al usuario cómo se llama. " + KIT_NOTE
  );
});

test("getProductSales: cada palabra es un filtro y % _ \\ se escapan", async () => {
  const queries = mockPool([]);
  await executeTool("getProductSales", { product_name: "coca 100%_light\\", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  assert.deepEqual(queries[0].params.slice(3), ["%coca%", "%100\\%\\_light\\\\%"]);
  assert.match(queries[0].sql, /ILIKE \$4 AND .* ILIKE \$5/);
});

test("getProductSales: rechaza nombre vacío y fechas inválidas sin consultar", async () => {
  const queries = mockPool([]);
  for (const args of [{}, { product_name: "   " }, { product_name: "coca", start_date: "2026-10-20", end_date: "2026-10-16" }]) {
    const result = await executeTool("getProductSales", args, 7, ADMIN.id, ADMIN);
    assert.ok(result.error, JSON.stringify(args));
  }
  assert.equal(queries.length, 0);
});

test("getProductSales: más de 30 productos recorta el detalle pero el total incluye todos", async () => {
  mockPool(Array.from({ length: 35 }, (_, i) => ({ name: `Refresco ${i + 1}`, unit: "pieza", quantity: "2" })));
  const result = await executeTool("getProductSales", { product_name: "refresco", month: 10, year: 2026 }, 7, ADMIN.id, ADMIN);
  assert.equal(result.detalle_por_presentacion.length, 30);
  assert.equal(result.productos_no_listados, 5);
  assert.deepEqual(result.total_por_unidad, { pieza: 70 });
  assert.match(result.resumen_texto, /^"refresco" coincide con 35 productos distintos\. Cifra por producto: /);
  assert.match(result.resumen_texto, /; y 5 producto\(s\) más incluidos en el total\. Del 2026-10-01 al 2026-10-31 se vendieron 70 piezas en total entre los 35 productos/);
});

// Las devoluciones se restan en SQL; con el pool falso se revisa la forma de la consulta.
function returnsSubquery(sql) {
  const match = sql.match(/LEFT JOIN \(([\s\S]*?)\) ret ON ret\.sale_item_id = si\.id/);
  assert.ok(match, "falta el LEFT JOIN de devoluciones por sale_item_id");
  return match[1];
}

test("getProductSales: devolución aprobada resta del total", async () => {
  // 10 vendidas - 3 devueltas (aprobada): la consulta ya entrega el neto.
  const queries = mockPool([{ name: "Coca-Cola 600 ml", unit: "pieza", quantity: "7" }]);
  const result = await executeTool("getProductSales", { product_name: "coca", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  const { sql } = queries[0];
  assert.match(sql, /SUM\(si\.quantity - COALESCE\(ret\.returned, 0\)\) AS quantity/);
  const sub = returnsSubquery(sql);
  assert.match(sub, /SUM\(ri\.quantity_returned\) AS returned/);
  assert.match(sub, /JOIN returns r ON r\.id = ri\.return_id AND r\.business_id = ri\.business_id/);
  assert.match(sub, /ri\.business_id = \$1/);
  assert.match(sub, /r\.status = 'approved'/);
  assert.match(sub, /GROUP BY ri\.sale_item_id/);
  assert.deepEqual(result.total_por_unidad, { pieza: 7 });
});

test("getProductSales: devoluciones pendientes y rechazadas no restan", async () => {
  const queries = mockPool([]);
  await executeTool("getProductSales", { product_name: "coca", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  const { sql } = queries[0];
  const sub = returnsSubquery(sql);
  // Único filtro de estado: approved. pending y rejected no entran a la suma.
  assert.deepEqual(sub.match(/r\.status\s*(=|IN|<>|!=)[^\n]*/g), ["r.status = 'approved'"]);
  assert.doesNotMatch(sql, /pending|rejected/);
  // Solo la subconsulta aprobada resta: no hay otra lectura de returns.
  assert.equal(sql.match(/return_items/g).length, 1);
});

test("getProductSales: venta antigua sin unidad usa la del producto", async () => {
  const queries = mockPool([{ name: "Queso Oaxaca", unit: "kg", quantity: "3.5" }]);
  const result = await executeTool("getProductSales", { product_name: "queso oaxaca", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  assert.match(queries[0].sql, /COALESCE\(NULLIF\(si\.unidad_de_venta, ''\), p\.unidad_de_venta, 'pieza'\) AS unit/);
  assert.match(queries[0].sql, /GROUP BY 1, 2/);
  assert.deepEqual(result.total_por_unidad, { kg: 3.5 });
  assert.match(result.resumen_texto, /se vendieron 3\.5 kg de productos/);
  assert.doesNotMatch(result.resumen_texto, /\d piezas?\b/);
});

test("getProductSales: la advertencia de kits va en resumen_texto (y sigue en instrucciones)", async () => {
  mockPool([{ name: "Coca-Cola 600 ml", unit: "pieza", quantity: "2" }]);
  const single = await executeTool("getProductSales", { product_name: "coca", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  assert.ok(single.resumen_texto.endsWith(KIT_NOTE));
  assert.match(single.instrucciones, /No incluye piezas vendidas dentro de kits o combos/);

  mockPool([{ name: "A coca", unit: "pieza", quantity: "1" }, { name: "B coca", unit: "pieza", quantity: "1" }]);
  const multi = await executeTool("getProductSales", { product_name: "coca", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  assert.ok(multi.resumen_texto.endsWith(KIT_NOTE));

  mockPool([]);
  const none = await executeTool("getProductSales", { product_name: "coca", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  assert.ok(none.resumen_texto.endsWith(KIT_NOTE));
});

test("getProductSales: varios productos dice cuántos primero y da la cifra de cada uno antes del total", async () => {
  mockPool([
    { name: "Coca-Cola 600 ml", unit: "pieza", quantity: "10" },
    { name: "Cocada", unit: "pieza", quantity: "2" },
    { name: "Cocada", unit: "kg", quantity: "0.5" }
  ]);
  const result = await executeTool("getProductSales", { product_name: "coca", date: "2026-10-19" }, 7, ADMIN.id, ADMIN);
  // Cocada en dos unidades sigue siendo un solo producto.
  assert.match(result.resumen_texto, /^"coca" coincide con 2 productos distintos\. /);
  const perProduct = result.resumen_texto.indexOf("Cifra por producto: Coca-Cola 600 ml: 10 piezas; Cocada: 2 piezas; Cocada: 0.5 kg.");
  const total = result.resumen_texto.indexOf("El 2026-10-19 se vendieron 12 piezas y 0.5 kg en total entre los 2 productos (sin contar canceladas).");
  assert.ok(perProduct > 0, result.resumen_texto);
  assert.ok(total > perProduct, result.resumen_texto);
  assert.deepEqual(result.total_por_unidad, { pieza: 12, kg: 0.5 });
  assert.match(result.instrucciones, /Si hay varios productos, no presentes el total como de uno solo/);
});

test("getTopProducts: excluye canceladas y usa el rango resuelto", async () => {
  const queries = mockPool([{ name: "Coca-Cola 600 ml", quantity: "3", revenue: "60" }]);
  const result = await executeTool("getTopProducts", { date: "2026-10-16" }, 7, ADMIN.id, ADMIN);
  assert.deepEqual(queries[0].params, [7, "2026-10-16", "2026-10-16", 10]);
  assert.match(queries[0].sql, /COALESCE\(s\.status, 'completed'\) <> 'cancelled'/);
  assert.deepEqual(result, [{ name: "Coca-Cola 600 ml", quantity: 3, revenue: 60 }]);
});

test("getBusinessContext: 'Más vendidos hoy' excluye canceladas", async () => {
  const queries = mockPool([]);
  await getBusinessContext(7, null);
  const top = queries.find((q) => /SUM\(si\.quantity\) AS total_qty/.test(q.sql));
  assert.ok(top);
  assert.match(top.sql, /COALESCE\(s\.status, 'completed'\) <> 'cancelled'/);
});

test("buildSystemPrompt: 'ayer' cruza correctamente el inicio de mes y de año", () => {
  assert.match(buildSystemPrompt({ role: "admin" }, {}, new Date("2026-11-01T18:00:00Z")), /ayer \(2026-10-31\)/);
  assert.match(buildSystemPrompt({ role: "admin" }, {}, new Date("2027-01-01T18:00:00Z")), /ayer \(2026-12-31\)/);
});
