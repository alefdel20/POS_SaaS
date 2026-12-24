import type { Sale } from "../types";
import type { RestaurantPayment } from "../types/restaurant";

export type RegisteredSale = Pick<Sale, "id" | "total" | "sale_date" | "sale_time"> & { cancelled?: boolean };

type RequestError = Error & { status?: number; details?: unknown };

// crypto.randomUUID no existe en sitios sin HTTPS ni en navegadores viejos; getRandomValues si.
export function createSaleKey() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// La llave de este cobro ya tiene una venta con otros datos, o cancelada.
export function getSaleConflict(error: unknown): RegisteredSale | null {
  const details = (error as RequestError | null)?.details as (RegisteredSale & { code?: string }) | null | undefined;
  return details?.code === "SALE_KEY_CONFLICT" ? details : null;
}

// La llave de este pago de restaurante ya tiene un pago con otros datos.
export function getPaymentConflict(error: unknown): RestaurantPayment | null {
  const details = (error as RequestError | null)?.details as { code?: string; payment: RestaurantPayment } | null | undefined;
  return details?.code === "PAYMENT_KEY_CONFLICT" ? details.payment : null;
}

// Sin respuesta o con error 5xx no se sabe si el cobro quedo guardado.
export function getSaleErrorMessage(
  error: unknown,
  fallback: string,
  uncertain = "No pudimos confirmar si la venta se guardó. Vuelve a cobrar sin salir ni limpiar el carrito: no se duplicará."
) {
  const { status, message } = (error ?? {}) as Partial<RequestError>;
  if (!status || status >= 500) {
    return uncertain;
  }
  return message || fallback;
}
