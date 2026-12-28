import { useEffect, useRef, type ReactNode } from "react";
import type { RestaurantPayment } from "../types/restaurant";
import { currency, shortDate } from "../utils/format";
import type { RegisteredSale } from "../utils/saleRetry";
import { getPaymentMethodLabel } from "../utils/uiLabels";

function SaleSummary({ sale }: { sale: RegisteredSale }) {
  return (
    <div className="total-box">
      <span>Venta #{sale.id} · {shortDate(sale.sale_date)} · {String(sale.sale_time).slice(0, 5)} h</span>
      <strong>{currency(sale.total)}</strong>
    </div>
  );
}

function PaymentSummary({ label, payment }: { label?: string; payment: RestaurantPayment }) {
  return (
    <div className="total-box">
      <span>{label ? `${label} · ` : ""}{getPaymentMethodLabel(payment.payment_method)} · {payment.paid_at} h</span>
      <strong>{currency(Number(payment.amount))}</strong>
      {Number(payment.tip_amount) > 0 ? <span>Propina: {currency(Number(payment.tip_amount))}</span> : null}
    </div>
  );
}

function RegisteredNotice({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  // Foco en la tarjeta y no en el boton: un Enter repetido no debe cerrar el aviso sin leerlo.
  useEffect(() => { cardRef.current?.focus(); }, []);

  return (
    <div className="modal-backdrop" role="presentation">
      <div aria-labelledby="registered-notice-title" aria-modal="true" className="modal-card" ref={cardRef} role="alertdialog" tabIndex={-1}>
        <div className="panel-header">
          <h3 id="registered-notice-title">{title}</h3>
        </div>
        {children}
        <div className="inline-actions modal-actions-end">
          <button className="button ghost" onClick={onClose} type="button">Entendido</button>
        </div>
      </div>
    </div>
  );
}

// El reintento devolvio una venta que ya estaba guardada.
export function RegisteredSaleNotice({ sale, onClose }: { sale: RegisteredSale; onClose: () => void }) {
  return (
    <RegisteredNotice onClose={onClose} title="Esta venta ya estaba registrada">
      <SaleSummary sale={sale} />
      <p>El primer intento sí se guardó. No se creó otra venta ni se descontó inventario de nuevo.</p>
    </RegisteredNotice>
  );
}

// El reintento devolvio un pago de restaurante que ya estaba guardado.
export function RegisteredPaymentNotice({ label, payment, remaining, onClose }: { label: string; payment: RestaurantPayment; remaining: number; onClose: () => void }) {
  return (
    <RegisteredNotice onClose={onClose} title="Este pago ya estaba registrado">
      <PaymentSummary label={label} payment={payment} />
      <p>El primer intento sí se guardó. No se registró otro pago.</p>
      <p>{remaining > 0 ? `Saldo pendiente: ${currency(remaining)}` : "La cuenta quedó pagada."}</p>
    </RegisteredNotice>
  );
}

// El pago ya se guardo con otros datos. Sin opcion de "cobrar como nuevo": cerraria la cuenta con dinero no cobrado.
export function PaymentConflictNotice({ payment, disabled, onUse }: { payment: RestaurantPayment; disabled: boolean; onUse: () => void }) {
  return (
    <div className="warning-box">
      <p>Un intento anterior de este pago sí se guardó, con otros datos:</p>
      <PaymentSummary payment={payment} />
      <p>No se registró nada nuevo.</p>
      <button className="button ghost" disabled={disabled} onClick={onUse} type="button">Usar ese pago</button>
    </div>
  );
}

// El cobro ya tiene una venta con otros datos: el cajero decide si cobra otra.
export function SaleConflictNotice({ sale, disabled, onChargeAsNew }: { sale: RegisteredSale; disabled: boolean; onChargeAsNew: () => void }) {
  return (
    <div className="warning-box">
      <p>{sale.cancelled
        ? "La venta de este cobro ya fue cancelada:"
        : "Un intento anterior de este cobro sí se guardó, con otros datos:"}</p>
      <SaleSummary sale={sale} />
      <p>No se registró nada nuevo. Si lo que tienes en pantalla es una venta distinta, cóbrala aparte.</p>
      <button className="button ghost" disabled={disabled} onClick={onChargeAsNew} type="button">Cobrar como venta nueva</button>
    </div>
  );
}
