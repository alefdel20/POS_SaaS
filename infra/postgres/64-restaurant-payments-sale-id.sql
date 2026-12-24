-- =============================================================================
-- Migration 64: restaurant_payments.sale_id (pago dividido por método)
-- =============================================================================
-- Contexto: al cerrar una cuenta de restaurante se crea UNA venta con un solo
-- payment_method, aunque se haya pagado con varios métodos. Enlazar cada pago
-- con su venta permite que el corte reparta efectivo/tarjeta/transferencia.
--
-- Aditiva e idempotente. Las ventas anteriores no se rellenan: quedan con su
-- método único. También la aplica backend/src/db/init.js al arrancar.
-- =============================================================================

ALTER TABLE restaurant_payments
  ADD COLUMN IF NOT EXISTS sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_restaurant_payments_sale_id ON restaurant_payments(sale_id);
