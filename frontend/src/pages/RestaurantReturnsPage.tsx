import { FormEvent, useEffect, useState } from "react";
import { apiRequest } from "../api/client";
import SaleReturnModal from "../components/SaleReturnModal";
import { useAuth } from "../context/AuthContext";
import type { Sale, SaleDetail } from "../types";
import { currency, shortDate } from "../utils/format";
import { hasAnyRole, ROUTE_ROLES } from "../utils/roles";
import { getPaymentMethodLabel } from "../utils/uiLabels";

export function RestaurantReturnsPage() {
  const { token, user } = useAuth();
  const [recentSales, setRecentSales] = useState<Sale[]>([]);
  const [detail, setDetail] = useState<SaleDetail | null>(null);
  const [folio, setFolio] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!token) return;
    apiRequest<Sale[]>("/sales/recent", { token })
      .then(setRecentSales)
      .catch((loadError) => setError(loadError instanceof Error ? loadError.message : "No fue posible cargar las ventas"));
  }, [token]);

  async function openSale(saleId: number) {
    if (!token || loading) return;
    setLoading(true);
    setError("");
    setDetail(null);
    try {
      setDetail(await apiRequest<SaleDetail>(`/sales/${saleId}`, { token }));
    } catch (loadError) {
      const message = loadError instanceof Error ? loadError.message : "No fue posible cargar la venta";
      setError(message === "Sale not found" ? "No existe una venta con ese folio" : message);
    } finally {
      setLoading(false);
    }
  }

  function handleSearch(event: FormEvent) {
    event.preventDefault();
    openSale(Number(folio));
  }

  return (
    <section className="page-grid">
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>Devoluciones</h2>
            <p className="muted">Elige una venta reciente o búscala por folio.</p>
          </div>
        </div>
        <form className="inline-actions" onSubmit={handleSearch}>
          <input
            aria-label="Folio de la venta"
            min={1}
            onChange={(event) => setFolio(event.target.value)}
            placeholder="Folio de la venta"
            required
            step={1}
            type="number"
            value={folio}
          />
          <button className="button" disabled={loading} type="submit">Buscar</button>
        </form>
        {error ? <p className="error-text" role="alert">{error}</p> : null}
        {loading ? <p className="muted">Cargando venta...</p> : null}
        {detail ? (
          <div className="info-card">
            <h3>Venta #{detail.folio}</h3>
            <p>{shortDate(detail.sale_date)} {detail.sale_time?.slice(0, 5)} · {detail.cashier_name || "-"} · {getPaymentMethodLabel(detail.payment_method)} · {currency(detail.total)}</p>
            {detail.status === "cancelled" ? <p>Esta venta está anulada.</p> : null}
            <ul>
              {detail.items.map((item) => (
                <li key={item.id}>{item.quantity} × {item.product_name} ({currency(item.subtotal)})</li>
              ))}
            </ul>
            <SaleReturnModal
              key={detail.id}
              canAuthorizeReturn={hasAnyRole(user?.role, ROUTE_ROLES.gerente)}
              onClose={() => {}}
              onSuccess={() => {}}
              saleDetail={detail}
              token={token ?? ""}
            />
          </div>
        ) : null}
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2>Últimas 10 ventas</h2>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Folio</th>
                <th>Fecha</th>
                <th>Cajero</th>
                <th>Pago</th>
                <th>Productos</th>
                <th>Total</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {recentSales.map((sale) => (
                <tr className={detail?.id === sale.id ? "table-row-active" : ""} key={sale.id}>
                  <td>#{sale.id}</td>
                  <td>{shortDate(sale.sale_date)} {sale.sale_time?.slice(0, 5)}</td>
                  <td>{sale.cashier_name}</td>
                  <td>{getPaymentMethodLabel(sale.payment_method)}</td>
                  <td>{sale.items_summary || "-"}</td>
                  <td>{currency(sale.total)}</td>
                  <td>
                    <button aria-label={`Ver venta ${sale.id}`} className="button ghost" disabled={loading} onClick={() => openSale(sale.id)} type="button">Ver</button>
                  </td>
                </tr>
              ))}
              {recentSales.length === 0 ? (
                <tr><td className="muted" colSpan={7}>No hay ventas recientes.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
