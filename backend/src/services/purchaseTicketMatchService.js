// Read-only preview for an extracted purchase ticket: supplier candidates and
// a catalog match per line. Three SELECTs, all WHERE business_id; matching
// happens in memory. Never creates suppliers or products and never touches
// stock or costs (no ensureSupplierReference, no restockProduct).
const pool = require("../db/pool");
const { requireActorBusinessId } = require("../utils/tenant");
const { normalizeLookup } = require("../utils/textLookup");
const { parseTicketText, similarityScore } = require("../utils/ticketLineSimilarity");

const MAX_SUPPLIER_CANDIDATES = 3;
const MAX_SUGGESTIONS = 3;
// Name similarity: above SIMILARITY_MATCH (and SIMILARITY_MARGIN clear of the
// runner-up) it is a match; from SIMILARITY_SUGGEST up only a suggestion.
const SIMILARITY_MATCH = 0.8;
const SIMILARITY_MARGIN = 0.1;
const SIMILARITY_SUGGEST = 0.4;

const SUPPLIER_CONFIDENCE = { exact: 1, normalized: 0.9, contains: 0.6 };
// similar is reported as method "name" (the method set the UI knows) with a
// confidence below an exact name match.
const MATCH_CONFIDENCE = { barcode: 1, supplier_code: 0.95, sku: 0.9, supplier_name: 0.85, name: 0.8, similar: 0.75 };

// Legal-entity suffixes, already in normalizeLookup form ("S.A. de C.V." ->
// "s a de c v"). Longest first so "s a de c v" wins over "s a".
const LEGAL_SUFFIXES = [
  "s a p i de c v", "sapi de cv", "s a b de c v", "sab de cv", "s de r l de c v", "s de rl de cv",
  "s a de c v", "sa de cv", "s de r l", "s de rl", "s en c", "s a s", "sas", "s a", "sa", "s c", "sc",
  "a c", "ac", "de c v", "de cv"
];

function stripLegalSuffix(key) {
  let result = key;
  let changed = true;
  while (changed && result) {
    changed = false;
    for (const suffix of LEGAL_SUFFIXES) {
      if (result.endsWith(` ${suffix}`)) {
        result = result.slice(0, -suffix.length - 1).trim();
        changed = true;
        break;
      }
    }
  }
  return result;
}

function containsWords(haystack, needle) {
  return needle.length >= 4 && ` ${haystack} `.includes(` ${needle} `);
}

// Up to 3 suppliers of this business whose name looks like the one read.
function rankSupplierCandidates(rawName, suppliers) {
  const raw = String(rawName || "").replace(/\s+/g, " ").trim().toLowerCase();
  const core = stripLegalSuffix(normalizeLookup(rawName));
  if (!raw || !core) return [];

  const candidates = [];
  for (const supplier of suppliers) {
    const name = String(supplier.name || "").replace(/\s+/g, " ").trim().toLowerCase();
    const supplierCore = stripLegalSuffix(normalizeLookup(supplier.name));
    if (!name || !supplierCore) continue;

    let confidence = null;
    if (name === raw) confidence = SUPPLIER_CONFIDENCE.exact;
    else if (supplierCore === core) confidence = SUPPLIER_CONFIDENCE.normalized;
    else if (containsWords(core, supplierCore) || containsWords(supplierCore, core)) confidence = SUPPLIER_CONFIDENCE.contains;

    if (confidence !== null) candidates.push({ id: Number(supplier.id), name: supplier.name, confidence });
  }

  return candidates
    .sort((a, b) => b.confidence - a.confidence || a.name.localeCompare(b.name) || a.id - b.id)
    .slice(0, MAX_SUPPLIER_CANDIDATES);
}

function pushIndex(map, key, productId) {
  if (!key) return;
  const ids = map.get(key) || new Set();
  ids.add(productId);
  map.set(key, ids);
}

function buildMatchContext(products, catalogRows) {
  const productsById = new Map();
  const byBarcode = new Map();
  const bySku = new Map();
  const byName = new Map();
  const tokens = [];
  for (const product of products) {
    const id = Number(product.id);
    productsById.set(id, product);
    pushIndex(byBarcode, normalizeLookup(product.barcode), id);
    pushIndex(bySku, normalizeLookup(product.sku), id);
    const nameKey = normalizeLookup(product.name);
    pushIndex(byName, nameKey, id);
    tokens.push({ id, text: parseTicketText(product.name) });
  }

  // Catalog rows count only when they point to a product loaded above
  // (same business, active).
  const byCatalogCode = new Map();
  const byCatalogName = new Map();
  for (const row of catalogRows) {
    const id = Number(row.product_id);
    if (!productsById.has(id)) continue;
    pushIndex(byCatalogCode, normalizeLookup(row.supplier_product_code), id);
    pushIndex(byCatalogName, normalizeLookup(row.supplier_product_name), id);
  }

  return { productsById, byBarcode, bySku, byName, byCatalogCode, byCatalogName, tokens };
}

function productRef(product) {
  return { product_id: Number(product.id), name: product.name, sku: product.sku || null };
}

// [{ id, score }] at or above SIMILARITY_SUGGEST, best first.
function similarProducts(rawName, context, excluded) {
  const ticket = parseTicketText(rawName);
  if (!ticket.words.size) return [];
  const scored = [];
  for (const { id, text } of context.tokens) {
    if (excluded.has(id)) continue;
    const score = similarityScore(ticket, text);
    if (score >= SIMILARITY_SUGGEST) scored.push({ id, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.id - b.id);
}

// Only a single clear winner above SIMILARITY_MATCH becomes a match.
function isClearWinner(scored) {
  const [best, second] = scored;
  return Boolean(best) && best.score > SIMILARITY_MATCH && (!second || best.score - second.score >= SIMILARITY_MARGIN);
}

// Exact methods in priority order. A key shared by several products is
// ambiguous: no match from it, its products become suggestions instead.
function matchLine(line, context) {
  const nameKey = normalizeLookup(line.name);
  const skuKey = normalizeLookup(line.sku);
  const steps = [
    ["barcode", context.byBarcode, normalizeLookup(line.barcode)],
    ["supplier_code", context.byCatalogCode, skuKey],
    ["sku", context.bySku, skuKey],
    ["supplier_name", context.byCatalogName, nameKey],
    ["name", context.byName, nameKey]
  ];

  const ambiguous = [];
  for (const [method, index, key] of steps) {
    const ids = key ? index.get(key) : null;
    if (!ids) continue;
    if (ids.size === 1) {
      const product = context.productsById.get([...ids][0]);
      return { match: { ...productRef(product), confidence: MATCH_CONFIDENCE[method], method }, suggestions: [] };
    }
    for (const id of ids) if (!ambiguous.includes(id)) ambiguous.push(id);
  }

  const similar = similarProducts(line.name, context, new Set(ambiguous));
  if (!ambiguous.length && isClearWinner(similar)) {
    const product = context.productsById.get(similar[0].id);
    return { match: { ...productRef(product), confidence: MATCH_CONFIDENCE.similar, method: "name" }, suggestions: [] };
  }

  const suggestionIds = [...ambiguous, ...similar.map((entry) => entry.id)];
  return {
    match: null,
    suggestions: suggestionIds.slice(0, MAX_SUGGESTIONS).map((id) => productRef(context.productsById.get(id)))
  };
}

// Several photos of one ticket: safety net behind the model's own de-duplication.
// The last BOUNDARY_LINES lines of photo k are compared with the first
// BOUNDARY_LINES of photo k+1; a later line that looks like the same row
// photographed twice (similar name, same qty, cost within 0.01) gets
// possible_duplicate_of = index of the earlier line. Lines are only flagged,
// never removed: the user decides. Returns Map(lineIndex -> earlierIndex).
const BOUNDARY_LINES = 3;
const DUPLICATE_SIMILARITY = 0.9;

function sameNumber(a, b, tolerance) {
  return a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) < tolerance;
}

function findBoundaryDuplicates(lines, imageCount) {
  const flags = new Map();
  if (imageCount < 2) return flags;
  const indexed = lines.map((line, index) => ({ ...line, index, image_index: line.image_index ?? 0 }));
  for (let k = 0; k < imageCount - 1; k += 1) {
    const tail = indexed.filter((line) => line.image_index === k).slice(-BOUNDARY_LINES);
    const head = indexed.filter((line) => line.image_index === k + 1).slice(0, BOUNDARY_LINES);
    for (const later of head) {
      const earlier = tail.find((candidate) =>
        sameNumber(candidate.qty, later.qty, 1e-9)
        && sameNumber(candidate.unit_cost, later.unit_cost, 0.01)
        && similarityScore(parseTicketText(candidate.name), parseTicketText(later.name)) >= DUPLICATE_SIMILARITY);
      if (earlier) flags.set(later.index, earlier.index);
    }
  }
  return flags;
}

// Tickets that break down tax at the end (subtotal + IVA) print line prices
// without tax; costs are stored WITH tax, so those lines are scaled up.
// TAX_MATCH_TOLERANCE: the sum of the lines "matches" subtotal or total when
// within max($1, 0.5% of subtotal). Covers per-line cent rounding and unit
// costs the model derived as amount / qty; a 16% IVA gap is 32x wider. When
// the gap is so small that the lines are near both subtotal and total
// (tiny tax or tickets under ~$7), nothing is adjusted.
// TAX_FACTOR_*: total / subtotal must be in [1.005, 1.17]: above 16% IVA
// (+ slack for rounding) means IEPS, tips or a misread; below 0.5% is noise.
// Never adjusts twice: adjusted lines already add up to total, which is checked first.
// shortcut: the tax is prorated over EVERY line, so tickets mixing taxed, exempt,
// tasa 0 or IEPS items get tax spread onto items that carry none; a per-line
// tax_rate would fix it if purchase_ticket_extractions shows it happens often.
const TAX_MATCH_TOLERANCE_MIN = 1;
const TAX_MATCH_TOLERANCE_RATIO = 0.005;
const TAX_FACTOR_MIN = 1.005;
const TAX_FACTOR_MAX = 1.17;

function roundTo(value, scale) {
  const factor = 10 ** scale;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

// Returns { lines, taxAdjusted, taxFactor } (taxFactor: the multiplier applied,
// null when nothing was adjusted). Never mutates ticket.
function applyTicketTax(ticket) {
  const { lines, total, subtotal, tax_total: taxTotal } = ticket;
  const unchanged = { lines, taxAdjusted: false, taxFactor: null };
  if (!lines.length || !(total > 0) || !(subtotal > 0) || !(taxTotal > 0)) return unchanged;
  if (lines.some((line) => line.qty === null || line.unit_cost === null)) return unchanged;

  const linesSum = lines.reduce((sum, line) => sum + line.qty * line.unit_cost, 0);
  const tolerance = Math.max(TAX_MATCH_TOLERANCE_MIN, subtotal * TAX_MATCH_TOLERANCE_RATIO);
  const near = (a, b) => Math.abs(a - b) <= tolerance;
  const factor = total / subtotal;
  // Prices already include tax, the breakdown does not add up (discounts, IEPS),
  // or the lines are not the subtotal: keep today's behavior and its warning.
  if (near(linesSum, total) || !near(linesSum, subtotal) || !near(subtotal + taxTotal, total)) return unchanged;
  if (factor < TAX_FACTOR_MIN || factor > TAX_FACTOR_MAX) return unchanged;

  // Scaled by total / linesSum (≈ total / subtotal, checked above) so the
  // adjusted lines add up to the ticket total to the cent: no mismatch warning.
  // 5 decimals = purchase_ticket_lines.unit_cost NUMERIC(12, 5).
  const applied = total / linesSum;
  return {
    lines: lines.map((line) => ({ ...line, unit_cost: roundTo(line.unit_cost * applied, 5) })),
    taxAdjusted: true,
    taxFactor: applied
  };
}

async function buildTicketPreview(actor, ticket, { imageSha256, imageCount = 1, hideCosts }) {
  const businessId = requireActorBusinessId(actor);

  const [{ rows: suppliers }, { rows: products }] = await Promise.all([
    pool.query(
      `SELECT id, name
       FROM suppliers
       WHERE business_id = $1 AND is_active = TRUE`,
      [businessId]
    ),
    pool.query(
      `SELECT id, name, sku, barcode
       FROM products
       WHERE business_id = $1 AND is_active = TRUE AND status = 'activo'
       ORDER BY id ASC`,
      [businessId]
    )
  ]);

  const supplierCandidates = rankSupplierCandidates(ticket.supplier_name, suppliers);

  // supplier_product_code / supplier_product_name only from the top candidate.
  let catalogRows = [];
  if (supplierCandidates.length) {
    ({ rows: catalogRows } = await pool.query(
      `SELECT product_id, supplier_product_code, supplier_product_name
       FROM supplier_catalog_items
       WHERE business_id = $1 AND supplier_id = $2 AND is_active = TRUE AND product_id IS NOT NULL`,
      [businessId, supplierCandidates[0].id]
    ));
  }

  const context = buildMatchContext(products, catalogRows);
  // Computed before costs are hidden: the cost comparison still applies for cajero.
  const duplicates = findBoundaryDuplicates(ticket.lines, imageCount);
  const { lines, taxAdjusted } = applyTicketTax(ticket);

  const preview = {
    ticket: {
      supplier_name_raw: ticket.supplier_name,
      date: ticket.date,
      total: ticket.total,
      folio: ticket.folio,
      image_sha256: imageSha256,
      image_count: imageCount,
      tax_adjusted: taxAdjusted
    },
    supplier_candidates: supplierCandidates,
    lines: lines.map((line, index) => ({
      index,
      raw_name: line.name,
      qty: line.qty,
      unit_cost: line.unit_cost,
      image_index: line.image_index ?? 0,
      possible_duplicate_of: duplicates.has(index) ? duplicates.get(index) : null,
      ...matchLine(line, context)
    }))
  };

  // Cajero never sees costs: the keys are removed, not nulled.
  if (hideCosts) {
    delete preview.ticket.total;
    for (const line of preview.lines) delete line.unit_cost;
  }

  return preview;
}

module.exports = {
  SIMILARITY_MATCH,
  SIMILARITY_SUGGEST,
  stripLegalSuffix,
  rankSupplierCandidates,
  buildMatchContext,
  matchLine,
  findBoundaryDuplicates,
  applyTicketTax,
  buildTicketPreview
};
