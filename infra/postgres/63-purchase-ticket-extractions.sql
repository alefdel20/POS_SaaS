-- =============================================================================
-- Migration 63: purchase_ticket_extractions (log por llamada de "Cargar ticket")
-- =============================================================================
-- Contexto: ai_token_usage solo acumula tokens por mes y negocio. Para medir la
-- precision de la extraccion con IA se registra cada llamada (tokens, latencia,
-- estado, renglones leidos) y, al confirmar la compra, se enlaza con
-- purchase_tickets y se mide cuanto edito el usuario.
--
-- Agrega:
--   purchase_ticket_extractions              — una fila por extraccion
--   idx_pt_extractions_business_created      — consultas por negocio y fecha
--   idx_pt_extractions_business_hash         — enlace extraccion -> compra
--
-- extracted_lines guarda precios de proveedores: toda consulta filtra por business_id.
--
-- Espejo de backend/src/db/init.js (ensureSchema, despues de purchase_ticket_lines;
-- ALTERs de tax_adjusted/tax_factor; indices en ensureConstraints),
-- marcador "2026-12-14 TICKET-EXTRACTIONS-1".
--
-- Safety properties (mismo patron que las demas migraciones aditivas):
--   Idempotente    — CREATE TABLE / ADD COLUMN / CREATE INDEX IF NOT EXISTS son no-op en una segunda corrida.
--   Atomico        — BEGIN/COMMIT unico.
--   No destructivo — tabla nueva; no toca columnas ni datos existentes.
--   Base compartida con la landing: la landing no lee ni escribe esta tabla.
--
-- Depends on: users, purchase_tickets (creadas en init.js ensureSchema).
--
-- Staging:
--   docker exec -i [container] psql -U dev -d stagingdev \
--     < infra/postgres/63-purchase-ticket-extractions.sql
--
-- Produccion:
--   docker exec -i [container] psql -U admin -d ankode \
--     < infra/postgres/63-purchase-ticket-extractions.sql
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Guard: verifica que las tablas referenciadas existan
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'purchase_tickets'
  ) THEN
    RAISE EXCEPTION 'public.purchase_tickets does not exist.';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Tabla
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS purchase_ticket_extractions (
  id BIGSERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL,
  user_id INTEGER REFERENCES users(id),
  user_role VARCHAR(30),
  provider VARCHAR(30) NOT NULL DEFAULT 'anthropic',
  model VARCHAR(80),
  image_count SMALLINT NOT NULL,
  image_sha256 CHAR(64),
  status VARCHAR(20) NOT NULL CHECK (status IN ('ok', 'unreadable', 'error')),
  error_code VARCHAR(40),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER,
  lines_extracted SMALLINT NOT NULL DEFAULT 0,
  lines_matched SMALLINT,
  total_read BOOLEAN,
  extracted_lines JSONB,
  purchase_ticket_id BIGINT REFERENCES purchase_tickets(id),
  lines_confirmed SMALLINT,
  lines_edited SMALLINT,
  lines_removed SMALLINT,
  products_overridden SMALLINT,
  confirmed_at TIMESTAMP,
  tax_adjusted BOOLEAN,
  tax_factor NUMERIC(8, 5),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- 2. Columnas de ajuste de IVA (por si la tabla existia sin ellas)
-- ---------------------------------------------------------------------------
ALTER TABLE purchase_ticket_extractions ADD COLUMN IF NOT EXISTS tax_adjusted BOOLEAN;
ALTER TABLE purchase_ticket_extractions ADD COLUMN IF NOT EXISTS tax_factor NUMERIC(8, 5);

-- ---------------------------------------------------------------------------
-- 3. Indices
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_pt_extractions_business_created
  ON purchase_ticket_extractions(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pt_extractions_business_hash
  ON purchase_ticket_extractions(business_id, image_sha256) WHERE purchase_ticket_id IS NULL;

COMMIT;
