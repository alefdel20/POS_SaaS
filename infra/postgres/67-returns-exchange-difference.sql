-- =============================================================================
-- Migration 67: returns.exchange_difference (diferencia cobrada o regresada en un cambio)
-- =============================================================================
-- Contexto: en un cambio de producto la caja cobra o regresa la diferencia, pero
-- no se guardaba y el dinero no entraba al Corte Diario ni a Finanzas.
--
--   returns.exchange_difference                 entregado - devuelto (> 0 se cobra, < 0 se regresa)
--   returns.exchange_difference_payment_method  cash | card | transfer; NULL si no se cobro nada
--   exchange_items.unit_cost                    costo del producto entregado al hacer el cambio
--
-- Aditiva e idempotente. Los cambios anteriores quedan en NULL y no mueven sus
-- cortes. Tambien la aplica backend/src/db/init.js al arrancar.
-- Base compartida con la landing: columnas nulas; un INSERT que no las mencione
-- sigue funcionando.
--
-- Revertir (solo despues de volver al codigo anterior: el corte nuevo las lee):
--   ALTER TABLE exchange_items DROP COLUMN IF EXISTS unit_cost;
--   ALTER TABLE returns DROP COLUMN IF EXISTS exchange_difference_payment_method, DROP COLUMN IF EXISTS exchange_difference;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

ALTER TABLE returns ADD COLUMN IF NOT EXISTS exchange_difference NUMERIC(14, 5);
ALTER TABLE returns ADD COLUMN IF NOT EXISTS exchange_difference_payment_method VARCHAR(20);
ALTER TABLE exchange_items ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12, 5);

COMMIT;
