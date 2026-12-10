-- =============================================================================
-- Migration 62: pending_onboardings provisioning retry groundwork
-- =============================================================================
-- Contexto: si el aprovisionamiento falla despues de un cobro real, el cliente
-- pago pero no tiene negocio. pending_onboardings no guardaba que cargo de
-- Openpay pago cada alta, asi que un 'failed' por aprovisionamiento no se
-- distinguia de un 'failed' por cargo rechazado (charge.failed).
--
-- Agrega:
--   provision_attempts  INTEGER NOT NULL DEFAULT 0 — intentos de aprovisionar
--   last_attempt_at     TIMESTAMPTZ               — ultimo intento
--   openpay_charge_id   VARCHAR(100)              — cargo verificado con Openpay
--                                                   (lo guarda el webhook)
--   idx_pending_onboardings_status_updated        — consulta de casos atorados
--
-- Espejo de backend/src/db/init.js (ensureSchema, junto al DDL de
-- pending_onboardings), marcador "2026-12-09 PROVISIONING-RETRY-1".
--
-- Safety properties (mismo patron que las demas migraciones aditivas):
--   Idempotente    — ADD COLUMN / CREATE INDEX IF NOT EXISTS son no-op en una segunda corrida.
--   Atomico        — BEGIN/COMMIT unico.
--   No destructivo — no borra datos; filas existentes quedan con 0 / NULL.
--   Base compartida con la landing: columnas aditivas con default o nulas; un
--   INSERT que no las mencione sigue funcionando.
--
-- Depends on: pending_onboardings (creada en init.js ensureSchema).
--
-- Staging:
--   docker exec -i [container] psql -U dev -d stagingdev \
--     < infra/postgres/62-pending-onboardings-retry.sql
--
-- Produccion:
--   docker exec -i [container] psql -U admin -d ankode \
--     < infra/postgres/62-pending-onboardings-retry.sql
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Guard: verifica que la tabla objetivo exista
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'pending_onboardings'
  ) THEN
    RAISE EXCEPTION 'public.pending_onboardings does not exist.';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Columnas
-- ---------------------------------------------------------------------------
ALTER TABLE pending_onboardings ADD COLUMN IF NOT EXISTS provision_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pending_onboardings ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;
ALTER TABLE pending_onboardings ADD COLUMN IF NOT EXISTS openpay_charge_id VARCHAR(100);

-- ---------------------------------------------------------------------------
-- 2. Indice para GET /internal/provisioning/issues
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_pending_onboardings_status_updated
  ON pending_onboardings(status, updated_at);

COMMIT;
