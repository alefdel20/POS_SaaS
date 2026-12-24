-- =============================================================================
-- Migration 65: sales.idempotency_key (reintento de cobro sin duplicar la venta)
-- =============================================================================
-- Contexto: si se pierde la respuesta de POST /api/sales, la venta ya quedo
-- guardada pero la caja ve un error y reintenta. El cliente manda una llave por
-- intento de cobro; el reintento devuelve la venta original.
--
--   idempotency_key   llave generada en la caja (NULL: pantalla sin actualizar)
--   idempotency_hash  huella del carrito y el pago; misma llave con otra huella = 409
--
-- Aditiva e idempotente. Las ventas anteriores quedan en NULL. Tambien la aplica
-- backend/src/db/init.js al arrancar.
-- Base compartida con la landing: columnas nulas; un INSERT que no las mencione
-- sigue funcionando.
--
-- Revertir (opcional; el codigo anterior las ignora):
--   DROP INDEX IF EXISTS uq_sales_business_idempotency_key;
--   ALTER TABLE sales DROP COLUMN IF EXISTS idempotency_hash, DROP COLUMN IF EXISTS idempotency_key;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

ALTER TABLE sales ADD COLUMN IF NOT EXISTS idempotency_key UUID;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS idempotency_hash CHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_business_idempotency_key
  ON sales (business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

COMMIT;
