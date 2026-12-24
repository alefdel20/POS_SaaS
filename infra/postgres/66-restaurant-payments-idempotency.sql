-- =============================================================================
-- Migration 66: restaurant_payments.idempotency_key (reintento sin duplicar pago)
-- =============================================================================
-- Contexto: si se pierde la respuesta de un pago de restaurante, el pago ya quedo
-- guardado pero la caja ve un error y reintenta. En una cuenta dividida el
-- reintento contaba como el pago de otra persona y cerraba la cuenta con dinero
-- que nadie cobro. Mismo patron que la migracion 65 (sales).
--
--   idempotency_key   llave por persona o por cobro completo (NULL: pantalla sin actualizar)
--   idempotency_hash  huella de cuenta, monto y metodo; misma llave con otra huella = 409
--
-- Aditiva e idempotente. Los pagos anteriores quedan en NULL. Tambien la aplica
-- backend/src/db/init.js al arrancar.
-- Base compartida con la landing: columnas nulas; un INSERT que no las mencione
-- sigue funcionando.
--
-- Revertir (opcional; el codigo anterior las ignora):
--   DROP INDEX IF EXISTS uq_restaurant_payments_business_idempotency_key;
--   ALTER TABLE restaurant_payments DROP COLUMN IF EXISTS idempotency_hash, DROP COLUMN IF EXISTS idempotency_key;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

ALTER TABLE restaurant_payments ADD COLUMN IF NOT EXISTS idempotency_key UUID;
ALTER TABLE restaurant_payments ADD COLUMN IF NOT EXISTS idempotency_hash CHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_restaurant_payments_business_idempotency_key
  ON restaurant_payments (business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

COMMIT;
