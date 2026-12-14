// POST /products/restock/ticket/extract: preview only. One vision call (for
// 1 to 5 photos of the same ticket), the token count, and read-only
// matching. Nothing is written to inventory.
const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const asyncHandler = require("../utils/asyncHandler");
const { normalizeRole } = require("../utils/roles");
const { requireActorBusinessId } = require("../utils/tenant");
const llmService = require("../services/llmService");
const { extractPurchaseTicket } = require("../services/purchaseTicketService");
const { applyTicketTax, buildTicketPreview } = require("../services/purchaseTicketMatchService");
const aiChatService = require("../services/aiChatService");

const UNREADABLE_CODES = new Set(["AI_REFUSAL", "AI_MAX_TOKENS", "AI_INVALID_JSON", "TICKET_SCHEMA_INVALID"]);

// Counts against the same monthly quota requireAiAccess checks. A failure
// here must not hide the extraction result or its error.
async function recordTokens(actor, source) {
  const total = Number(source?.input_tokens || 0) + Number(source?.output_tokens || 0);
  if (!total) return;
  try {
    await aiChatService.updateTokenUsage(actor, total);
  } catch (error) {
    console.error(`[AI] ticket token usage not recorded: ${error.message}`);
  }
}

// One row per extraction in purchase_ticket_extractions. Same rule as
// recordTokens: a failure here never hides the extraction or its error.
// "unreadable" = the model answered but found no lines, which is what the
// prompt asks for when the photo is not a ticket (purchaseTicketService.js:57).
async function recordExtraction(req, { extraction, error, latencyMs, preview }) {
  try {
    const lines = extraction?.ticket.lines || [];
    const status = error ? "error" : lines.length ? "ok" : "unreadable";
    const source = extraction || error;
    // Same pure function buildTicketPreview uses; the factor never goes to the client.
    const tax = extraction ? applyTicketTax(extraction.ticket) : null;
    await pool.query(
      `INSERT INTO purchase_ticket_extractions (
         business_id, user_id, user_role, model, image_count, image_sha256, status, error_code,
         input_tokens, output_tokens, latency_ms, lines_extracted, lines_matched, total_read, extracted_lines,
         tax_adjusted, tax_factor
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        requireActorBusinessId(req.user),
        req.user.id || null,
        normalizeRole(req.user.role) || null,
        String(extraction?.model || llmService.getModelName("vision") || "").slice(0, 80) || null,
        req.ticketImages.length,
        req.ticketImagesSha256 || null,
        status,
        error ? String(error.code || error.name || "UNKNOWN").slice(0, 40) : null,
        Number(source?.input_tokens || 0),
        Number(source?.output_tokens || 0),
        latencyMs,
        lines.length,
        preview ? preview.lines.filter((line) => line.match).length : null,
        extraction ? extraction.ticket.total !== null : null,
        extraction
          ? JSON.stringify(lines.map((line, index) => ({
            name: line.name,
            qty: line.qty,
            unit_cost: line.unit_cost,
            match_product_id: preview?.lines[index]?.match?.product_id ?? null
          })))
          : null,
        tax ? tax.taxAdjusted : null,
        tax ? tax.taxFactor : null
      ]
    );
  } catch (logError) {
    console.error(`[AI] ticket extraction log not recorded: ${logError.message}`);
  }
}

// Internal messages (provider, schema path) stay in the server log.
function toClientError(error) {
  if (UNREADABLE_CODES.has(error.code)) {
    console.warn(`[AI] ticket extraction failed: code=${error.code} ${error.message}`);
    return new ApiError(422, "No se pudo leer el ticket. Intenta con una foto más clara y completa.");
  }
  console.error(`[AI] ticket extraction error: ${error.message}`);
  return new ApiError(502, "El servicio de lectura de tickets no está disponible. Intenta más tarde.");
}

// 1 to 5 photos of the same ticket (uploadTicketImage), read in one call.
const extractRestockTicket = asyncHandler(async (req, res) => {
  const images = req.ticketImages.map((file) => ({ buffer: file.buffer, mimeType: file.mimetype }));
  const startedAt = Date.now();
  let extraction;
  try {
    extraction = await extractPurchaseTicket(images);
  } catch (error) {
    await recordExtraction(req, { error, latencyMs: Date.now() - startedAt });
    await recordTokens(req.user, error);
    throw toClientError(error);
  }
  const latencyMs = Date.now() - startedAt;
  await recordTokens(req.user, extraction);

  let preview;
  try {
    preview = await buildTicketPreview(req.user, extraction.ticket, {
      imageSha256: req.ticketImagesSha256,
      imageCount: images.length,
      hideCosts: normalizeRole(req.user.role) === "cajero"
    });
  } finally {
    // The call was billed even if the preview fails: log it either way.
    await recordExtraction(req, { extraction, latencyMs, preview });
  }
  res.json(preview);
});

module.exports = { extractRestockTicket };
