import { useEffect, useMemo, useRef, useState } from "react";
import { apiRequest } from "../api/client";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useAuth } from "../context/AuthContext";
import type { DailyCut, ManualCut, User } from "../types";
import { currency, dateLabel, shortDate } from "../utils/format";
import { isCashierRole, isManagementRole } from "../utils/roles";
import { MEXICO_CITY_TIMEZONE, formatMexicoCityDate, getMexicoCityDateInputValue } from "../utils/timezone";
import { resolveBusinessVertical } from "../utils/navigation";
import { computeCashCount } from "../utils/cashCount";
import { API_BASE_URL } from "../api/config";
import { AreaChart, Area, BarChart, Bar, PieChart, Pie, Cell, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from "recharts";

type FilterState = {
  date: string;
  date_from: string;
  date_to: string;
  user_id: string;
  month: string;
};

type Denominations = Record<string, number>;
type CashCutFilter = "all" | "cash" | "manual";
type HourlySale = { hour: number; total: number };
type CashSession = { session_id: number; opening_amount: number; opened_at: string; opened_by_name: string };

// opened_at is a UTC ISO string; older responses may lack the "Z".
function sessionDate(openedAt: string) {
  return new Date(openedAt.endsWith("Z") ? openedAt : `${openedAt}Z`);
}

// Always CDMX, whatever timezone the device uses.
function formatSessionTime(openedAt: string) {
  return sessionDate(openedAt).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", timeZone: MEXICO_CITY_TIMEZONE });
}

// Opened on an earlier CDMX calendar day (YYYY-MM-DD strings compare in order).
function isStaleSession(openedAt: string) {
  return getMexicoCityDateInputValue(sessionDate(openedAt)) < getMexicoCityDateInputValue();
}

type CashSessionHistoryItem = {
  session_id: number;
  status: "open" | "closed";
  branch_id: number | null;
  opening_amount: number;
  closing_amount: number | null;
  opened_at: string;
  closed_at: string | null;
  opened_by_name: string;
  closed_by_name: string | null;
  notes: string | null;
  duration_minutes: number;
  is_stale: boolean;
};
type CashSessionHistoryPage = { items: CashSessionHistoryItem[]; limit: number; offset: number; has_more: boolean };

const CASH_HISTORY_PAGE_SIZE = 30;

// "45 min", "5 h 12 min", "2 d 3 h".
function formatSessionDuration(totalMinutes: number) {
  const minutes = Math.max(0, Math.floor(Number(totalMinutes) || 0));
  if (minutes < 60) return `${minutes} min`;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return hours ? `${days} d ${hours} h` : `${days} d`;
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function formatSessionDateTime(iso: string) {
  return `${formatMexicoCityDate(sessionDate(iso))} ${formatSessionTime(iso)}`;
}

function CashSessionStatusBadge({ item }: { item: CashSessionHistoryItem }) {
  if (item.is_stale) return <span className="pill badge-preparing">Sin cerrar</span>;
  if (item.status === "open") return <span className="pill success">Abierta</span>;
  return <span className="pill badge-served">Cerrada</span>;
}

// Collapsed by default; loads on first expand. refreshKey (the current session id)
// changes after opening or closing a register, which reloads the first page.
function CashRegisterHistoryCard({ token, refreshKey }: { token: string | null; refreshKey: number }) {
  const isMobile = useMediaQuery("(max-width: 640px)");
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<CashSessionHistoryItem[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const loadedKeyRef = useRef<number | null>(null);

  async function loadPage(offset: number) {
    if (!token) return;
    try {
      setLoading(true);
      setError("");
      const page = await apiRequest<CashSessionHistoryPage>(
        `/daily-cuts/cash-register/history?limit=${CASH_HISTORY_PAGE_SIZE}&offset=${offset}`,
        { token }
      );
      setItems((previous) => (offset === 0 ? page.items : [...(previous || []), ...page.items]));
      setHasMore(page.has_more);
    } catch {
      setError("No fue posible cargar el historial de cajas.");
      // Failed first page: collapsing and expanding again retries it.
      if (offset === 0) loadedKeyRef.current = null;
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!expanded || loadedKeyRef.current === refreshKey) return;
    loadedKeyRef.current = refreshKey;
    loadPage(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expanded, refreshKey, token]);

  const duration = (item: CashSessionHistoryItem) =>
    item.status === "open" ? `abierta hace ${formatSessionDuration(item.duration_minutes)}` : formatSessionDuration(item.duration_minutes);
  const notesLine = (item: CashSessionHistoryItem) =>
    item.notes ? <span className="muted" style={{ display: "block", fontSize: "0.78rem", whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{item.notes}</span> : null;

  return (
    <div className="info-card" style={{ marginTop: "1rem" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "0.75rem" }}>
        <h3 style={{ margin: 0 }}>Historial de cajas</h3>
        <button
          aria-controls="cash-register-history"
          aria-expanded={expanded}
          className="button ghost"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          {expanded ? "Ocultar" : "Ver historial"}
        </button>
      </div>

      {expanded ? (
        <div id="cash-register-history" style={{ marginTop: "1rem", display: "grid", gap: "0.75rem" }}>
          {error ? <p className="error-text" role="alert" style={{ margin: 0 }}>{error}</p> : null}
          {items === null && loading ? <p className="muted" style={{ margin: 0 }}>Cargando...</p> : null}
          {items !== null && items.length === 0 && !error ? <p className="muted" style={{ margin: 0 }}>Aún no hay cajas registradas</p> : null}

          {items && items.length > 0 ? (
            isMobile ? (
              <div style={{ display: "grid", gap: "0.75rem" }}>
                {items.map((item) => (
                  <div className="stat-card" key={item.session_id} style={{ display: "grid", gap: "0.35rem", overflowWrap: "anywhere" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem" }}>
                      <strong>{formatSessionDateTime(item.opened_at)}</strong>
                      <CashSessionStatusBadge item={item} />
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "0.25rem 0.75rem", fontSize: "0.9rem" }}>
                      <span className="muted">Abrió</span><span>{item.opened_by_name || "—"}</span>
                      <span className="muted">Fondo inicial</span><span>{currency(item.opening_amount)}</span>
                      <span className="muted">Cierre</span><span>{item.closed_at ? formatSessionDateTime(item.closed_at) : "—"}</span>
                      <span className="muted">Cerró</span><span>{item.closed_by_name || "—"}</span>
                      <span className="muted">Efectivo contado</span><span>{item.closing_amount === null ? "—" : currency(item.closing_amount)}</span>
                      <span className="muted">Duración</span><span>{duration(item)}</span>
                    </div>
                    {notesLine(item)}
                  </div>
                ))}
              </div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Apertura</th>
                      <th>Abrió</th>
                      <th>Fondo inicial</th>
                      <th>Cierre</th>
                      <th>Cerró</th>
                      <th>Efectivo contado</th>
                      <th>Duración</th>
                      <th>Estado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr key={item.session_id}>
                        <td>{formatSessionDateTime(item.opened_at)}{notesLine(item)}</td>
                        <td>{item.opened_by_name || "—"}</td>
                        <td>{currency(item.opening_amount)}</td>
                        <td>{item.closed_at ? formatSessionDateTime(item.closed_at) : "—"}</td>
                        <td>{item.closed_by_name || "—"}</td>
                        <td>{item.closing_amount === null ? "—" : currency(item.closing_amount)}</td>
                        <td>{duration(item)}</td>
                        <td><CashSessionStatusBadge item={item} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : null}

          {items && hasMore ? (
            <div className="inline-actions">
              <button className="button ghost" disabled={loading} onClick={() => loadPage(items.length)} type="button">
                {loading ? "Cargando..." : "Ver más"}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function cashRegisterErrorMessage(error: unknown, fallback: string) {
  const status = (error as { status?: number })?.status;
  if (status === 403) return "No tienes permiso para abrir o cerrar la caja.";
  if (status === 404) return "No hay una caja abierta para cerrar.";
  if (status === 409) return "La caja ya fue cerrada por otra persona.";
  return error instanceof Error && error.message ? error.message : fallback;
}

const BILL_DENOMINATIONS: number[] = [1000, 500, 200, 100, 50, 20];
const COIN_DENOMINATIONS: number[] = [10, 5, 2, 1, 0.5];
const ALL_DENOMINATIONS: number[] = [...BILL_DENOMINATIONS, ...COIN_DENOMINATIONS];

function initialDenominations(): Denominations {
  const obj: Denominations = {};
  for (const d of ALL_DENOMINATIONS) obj[String(d)] = 0;
  return obj;
}

function formatDenomination(d: number): string {
  return d < 1 ? `$${d}` : `$${d.toLocaleString("es-MX")}`;
}

function getDefaultDateRange(): { date_from: string; date_to: string } {
  const today = getMexicoCityDateInputValue();
  const d = new Date(today + "T12:00:00");
  d.setDate(d.getDate() - 9);
  return { date_from: d.toISOString().slice(0, 10), date_to: today };
}

const defaultRange = getDefaultDateRange();
const emptyFilters: FilterState = {
  date: "",
  date_from: defaultRange.date_from,
  date_to: defaultRange.date_to,
  user_id: "",
  month: ""
};

function buildQuery(filters: FilterState) {
  const params = new URLSearchParams();
  if (filters.date) params.set("date", filters.date);
  if (filters.date_from) params.set("date_from", filters.date_from);
  if (filters.date_to) params.set("date_to", filters.date_to);
  if (filters.user_id) params.set("user_id", filters.user_id);
  if (filters.month) params.set("month", filters.month);
  const query = params.toString();
  return query ? `?${query}` : "";
}

function DiffCell({ diff }: { diff: number | null | undefined }) {
  if (diff == null) return <span>-</span>;
  if (diff === 0) return <span style={{ color: "var(--ankode-green)" }}>✅ Cuadra</span>;
  if (diff > 0) return <span style={{ color: "var(--warning)" }}>↑ +{currency(diff)} Sobrante</span>;
  return <span style={{ color: "var(--danger)" }}>↓ {currency(Math.abs(diff))} Faltante</span>;
}

export function DailyCutPage() {
  const { token, user } = useAuth();
  const hasSalesReports = user?.plan_features?.sales_reports === true;
  const [today, setToday] = useState<DailyCut | null>(null);
  const [history, setHistory] = useState<DailyCut[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [manualCuts, setManualCuts] = useState<ManualCut[]>([]);
  const [filters, setFilters] = useState<FilterState>(emptyFilters);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState<"" | "daily" | "monthly">("");
  const [savingManualCut, setSavingManualCut] = useState(false);
  const [denominations, setDenominations] = useState<Denominations>(initialDenominations);
  const [savingCashCount, setSavingCashCount] = useState(false);
  const [cashCountSuccess, setCashCountSuccess] = useState("");
  const [showCashCount, setShowCashCount] = useState(false);
  const [cashCutFilter, setCashCutFilter] = useState<CashCutFilter>("all");
  const [cashSession, setCashSession] = useState<CashSession | null>(null);
  const [openingInput, setOpeningInput] = useState("");
  const [openingCash, setOpeningCash] = useState(false);
  const [sessionError, setSessionError] = useState("");
  const [showCloseRegister, setShowCloseRegister] = useState(false);
  const [closingAmountInput, setClosingAmountInput] = useState("");
  const [closingNotes, setClosingNotes] = useState("");
  const [closingRegister, setClosingRegister] = useState(false);
  const [closeRegisterError, setCloseRegisterError] = useState("");
  const [hourlySales, setHourlySales] = useState<HourlySale[]>(() =>
    Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0 }))
  );

  async function loadCashSession() {
    if (!token) return null;
    const response = await apiRequest<CashSession | null>("/daily-cuts/cash-register/current", { token });
    setCashSession(response);
    return response;
  }

  async function loadToday() {
    if (!token) return;
    const response = await apiRequest<DailyCut>("/daily-cuts/today", { token });
    setToday(response);
  }

  async function loadHistory(activeFilters: FilterState) {
    if (!token) return;
    const response = await apiRequest<DailyCut[]>(`/daily-cuts${buildQuery(activeFilters)}`, { token });
    setHistory(response);
  }

  async function loadUsers() {
    if (!token) return;
    const response = await apiRequest<User[]>("/users", { token });
    setUsers(response);
  }

  async function loadManualCuts() {
    if (!token || isCashierRole(user?.role)) return;
    const response = await apiRequest<ManualCut[]>("/daily-cuts/manual", { token });
    setManualCuts(response);
  }

  async function loadHourlySales() {
    if (!token) return;
    const response = await apiRequest<HourlySale[]>("/daily-cuts/hourly", { token });
    setHourlySales(response);
  }

  useEffect(() => {
    if (!token) return;
    loadCashSession().catch(() => {});
    loadToday().catch((loadError) => {
      setError(loadError instanceof Error ? loadError.message : "No fue posible cargar el corte actual");
    });
    loadHistory(emptyFilters).catch((loadError) => {
      setError(loadError instanceof Error ? loadError.message : "No fue posible cargar el historial");
    });
    if (!isCashierRole(user?.role)) {
      loadUsers().catch((loadError) => {
        setError(loadError instanceof Error ? loadError.message : "No fue posible cargar usuarios");
      });
      loadManualCuts().catch((loadError) => {
        setError(loadError instanceof Error ? loadError.message : "No fue posible cargar cortes manuales");
      });
    } else {
      setUsers([]);
    }
  }, [token, user?.role]);

  useEffect(() => {
    if (!token || !hasSalesReports) return;
    loadHourlySales().catch(() => {});
  }, [token, hasSalesReports]);

  const todayCashReal = Number(today?.cash_real ?? 0);
  const todayCreditGenerated = Number(today?.credit_generated ?? today?.credit_total ?? 0);
  const todayCreditCollected = Number(today?.credit_collected ?? 0);

  const shareMessage = today
    ? `Corte Diario\nFecha: ${shortDate(today.cut_date)}\n\nIngresos (todos los métodos): ${currency(today.total_day)}\nEfectivo neto del día: ${currency(todayCashReal)}\nCredito generado: ${currency(todayCreditGenerated)}\nCobranza: ${currency(todayCreditCollected)}\nInversión en inventario (hoy): ${currency(today.inventory_restock_total || 0)}\nEfectivo: ${currency(today.cash_total)}\nTarjeta: ${currency(today.card_total)}\nTransferencia: ${currency(today.transfer_total)}\nFacturas: ${today.invoice_count}\n\nGanancia: ${currency(today.gross_profit)}\nTickets: ${today.ticket_count}`
    : "";
  const encodedShareMessage = encodeURIComponent(shareMessage);

  const activeUserName = useMemo(() => {
    if (!filters.user_id) return "Todos";
    return users.find((u) => u.id === Number(filters.user_id))?.full_name || `Usuario #${filters.user_id}`;
  }, [filters.user_id, users]);

  const isCashier = isCashierRole(user?.role);

  const previousComparableCut = useMemo(
    () => history.find((cut) => cut.cut_date !== today?.cut_date && !cut.month) || null,
    [history, today?.cut_date]
  );
  const totalComparison = today && previousComparableCut ? today.total_day - previousComparableCut.total_day : null;
  const profitComparison = today && previousComparableCut ? today.gross_profit - previousComparableCut.gross_profit : null;

  const cashCountedTotal = ALL_DENOMINATIONS.reduce((sum, d) => sum + (denominations[String(d)] || 0) * d, 0);
  const { expected: expectedCash, difference: cashDifference } = computeCashCount(
    Number(today?.opening_cash ?? 0),
    Number(today?.cash_real ?? 0),
    cashCountedTotal
  );

  const filteredManualCuts = useMemo(() => {
    if (cashCutFilter === "cash") return manualCuts.filter((c) => c.cash_counted_total != null);
    if (cashCutFilter === "manual") return manualCuts.filter((c) => c.cash_counted_total == null);
    return manualCuts;
  }, [manualCuts, cashCutFilter]);

  function closeCashCount() {
    setShowCashCount(false);
    setCashCountSuccess("");
  }

  async function saveCashCount() {
    if (!token) return;
    const diffLabel =
      cashDifference === 0
        ? "Cuadra"
        : cashDifference > 0
          ? `Sobrante $${cashDifference.toFixed(2)}`
          : `Faltante $${Math.abs(cashDifference).toFixed(2)}`;
    const autoNotes = `Conteo de caja: $${cashCountedTotal.toFixed(2)} contado vs $${expectedCash.toFixed(2)} esperado. Diferencia: ${cashDifference >= 0 ? "+" : ""}$${cashDifference.toFixed(2)} (${diffLabel})`;
    try {
      setSavingCashCount(true);
      setCashCountSuccess("");
      setError("");
      await apiRequest<ManualCut>("/daily-cuts/manual", {
        method: "POST",
        token,
        body: JSON.stringify({
          cut_date: today?.cut_date || undefined,
          notes: autoNotes,
          cash_count: denominations,
          cash_counted_total: cashCountedTotal,
          cash_difference: cashDifference
        })
      });
      setCashCountSuccess("Conteo guardado correctamente.");
      setDenominations(initialDenominations());
      if (!isCashier) await loadManualCuts();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "No fue posible guardar el conteo");
    } finally {
      setSavingCashCount(false);
    }
  }

  // closePrevious: "Cerrar y abrir nueva" (the backend closes the stale session in the same transaction).
  async function handleOpenCashRegister(closePrevious = false) {
    if (!token) return;
    const amount = parseFloat(openingInput);
    if (isNaN(amount) || amount < 0) {
      setSessionError("Ingresa un monto válido (>= 0)");
      return;
    }
    try {
      setOpeningCash(true);
      setSessionError("");
      await apiRequest("/daily-cuts/cash-register/open", {
        method: "POST",
        token,
        body: JSON.stringify(closePrevious ? { opening_amount: amount, close_previous: true } : { opening_amount: amount })
      });
      setOpeningInput("");
      await loadCashSession();
    } catch (err) {
      if ((err as { status?: number })?.status === 409) {
        // A session is already open (maybe not visible before): show it in the banner instead of an error.
        const session = await loadCashSession().catch(() => null);
        setSessionError(session ? "" : "Ya existe una caja abierta. Actualiza la página e intenta de nuevo.");
      } else {
        setSessionError(cashRegisterErrorMessage(err, "No fue posible abrir la caja"));
      }
    } finally {
      setOpeningCash(false);
    }
  }

  function openCloseRegisterDialog() {
    setClosingAmountInput("");
    setClosingNotes("");
    setCloseRegisterError("");
    setShowCloseRegister(true);
  }

  async function handleCloseCashRegister() {
    if (!token) return;
    const amountText = closingAmountInput.trim();
    const amount = amountText === "" ? undefined : Number(amountText);
    if (amount !== undefined && (!Number.isFinite(amount) || amount < 0)) {
      setCloseRegisterError("Ingresa un monto válido (>= 0) o déjalo vacío");
      return;
    }
    const notes = closingNotes.trim();
    try {
      setClosingRegister(true);
      setCloseRegisterError("");
      await apiRequest("/daily-cuts/cash-register/close", {
        method: "POST",
        token,
        body: JSON.stringify({ ...(amount !== undefined ? { closing_amount: amount } : {}), ...(notes ? { notes } : {}) })
      });
      setShowCloseRegister(false);
      setSessionError("");
      await loadCashSession();
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 404 || status === 409) {
        // Nothing left to close: refresh the banner and say why.
        setShowCloseRegister(false);
        setSessionError(cashRegisterErrorMessage(err, ""));
        await loadCashSession().catch(() => {});
      } else {
        setCloseRegisterError(cashRegisterErrorMessage(err, "No fue posible cerrar la caja"));
      }
    } finally {
      setClosingRegister(false);
    }
  }

  async function applyFilters() {
    try {
      setError("");
      await loadHistory(filters);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "No fue posible cargar el historial");
    }
  }

  async function resetFilters() {
    try {
      setFilters(emptyFilters);
      setError("");
      await loadHistory(emptyFilters);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "No fue posible reiniciar filtros");
    }
  }

  async function exportExcel(period: "daily" | "monthly") {
    if (!token) return;
    try {
      setExporting(period);
      setError("");
      const response = await fetch(`${API_BASE_URL}/daily-cuts/export?period=${period}${buildQuery(filters).replace("?", "&")}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({ message: "Request failed" }));
        throw new Error(errorBody.message || "Request failed");
      }
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      const disposition = response.headers.get("Content-Disposition");
      const filenameMatch = disposition?.match(/filename="(.+)"/);
      link.href = url;
      link.download = filenameMatch?.[1] || `corte-${period}.xlsx`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (downloadError) {
      setError(downloadError instanceof Error ? downloadError.message : "No fue posible exportar el corte");
    } finally {
      setExporting("");
    }
  }

  // kept per constraint — may be triggered externally or re-added later
  void savingManualCut;
  void setSavingManualCut;

  const sortedHistory = [...history].sort((a, b) => a.cut_date.localeCompare(b.cut_date));

  const vertical = resolveBusinessVertical(user?.pos_type);
  const grossProfitPath =
    vertical === "healthcare" ? "/health/admin/gross-profit"
    : vertical === "retail"   ? "/retail/admin/gross-profit"
    : "/gross-profit";

  return (
    <>
    <section className="page-grid">

      {/* ── Panel 1: Corte diario ── */}
      <div className="panel">
        {/* ── Sesión de caja ── */}
        <div className="info-card" style={{ marginBottom: "1rem" }}>
          {cashSession ? (() => {
            const stale = isStaleSession(cashSession.opened_at);
            const openedDate = formatMexicoCityDate(sessionDate(cashSession.opened_at));
            return (
              <div style={{ display: "grid", gap: "0.6rem" }}>
                {stale ? (
                  <p className="warning-text" role="alert" style={{ margin: 0, fontWeight: 600 }}>
                    ⚠️ La caja del {openedDate} sigue abierta. Ciérrala o cierra y abre una nueva para hoy.
                  </p>
                ) : null}
                <p style={{ margin: 0 }}>
                  <strong>Caja abierta</strong> — Fondo:{" "}
                  <strong>{currency(cashSession.opening_amount)}</strong>
                  {" | "}Abierta por: {cashSession.opened_by_name || "—"} el {openedDate} a las {formatSessionTime(cashSession.opened_at)}
                </p>
                <div className="inline-actions" style={{ alignItems: "center" }}>
                  {stale ? (
                    <>
                      <input
                        aria-label="Fondo inicial de la nueva caja"
                        type="number"
                        min={0}
                        step="0.01"
                        placeholder="Fondo inicial ($0.00)"
                        value={openingInput}
                        onChange={(e) => setOpeningInput(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") handleOpenCashRegister(true); }}
                        style={{ width: 180, flex: "1 1 160px" }}
                      />
                      <button className="button" disabled={openingCash} onClick={() => handleOpenCashRegister(true)} type="button">
                        {openingCash ? "Abriendo..." : "Cerrar y abrir nueva"}
                      </button>
                    </>
                  ) : null}
                  <button className="button ghost" disabled={openingCash} onClick={openCloseRegisterDialog} type="button">
                    Cerrar caja
                  </button>
                </div>
              </div>
            );
          })() : (
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.75rem" }}>
              <span className="muted">Caja no abierta</span>
              <input
                type="number"
                min={0}
                step="0.01"
                placeholder="Fondo inicial ($0.00)"
                value={openingInput}
                onChange={(e) => setOpeningInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") handleOpenCashRegister(); }}
                style={{ width: 180 }}
              />
              <button className="button" disabled={openingCash} onClick={() => handleOpenCashRegister()} type="button">
                {openingCash ? "Abriendo..." : "Abrir caja"}
              </button>
            </div>
          )}
          {sessionError ? <p className="error-text" style={{ margin: "0.5rem 0 0" }}>{sessionError}</p> : null}
        </div>
        <div className="panel-header">
          <div>
            <h2>
              Corte diario
              <span style={{ fontSize: "1rem", fontWeight: 400, color: "var(--muted)", marginLeft: "0.75rem" }}>
                {today ? shortDate(today.cut_date) : ""}
              </span>
            </h2>
            <p className="muted">{today ? dateLabel(today.cut_date) : "-"}</p>
          </div>
          <div className="share-actions">
            <button className="button ghost" onClick={() => setShowCashCount(true)} type="button">🪙 Corte de Caja</button>
            <a className="button ghost" href={`https://wa.me/?text=${encodedShareMessage}`} rel="noreferrer" target="_blank">Enviar por WhatsApp</a>
            <a className="button ghost" href={`mailto:?subject=Corte Diario ${today ? shortDate(today.cut_date) : ""}&body=${encodedShareMessage}`}>Enviar por correo</a>
          </div>
        </div>
        {error ? <p className="error-text">{error}</p> : null}
        <div style={{ overflowX: "hidden", width: "100%" }}>
          <div className="stats-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: "0.75rem" }}>
            <div className="stat-card"><span className="stat-label">Ingresos (todos los métodos)</span><strong className="stat-value">{today ? currency(today.total_day) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Efectivo neto del día</span><strong className="stat-value">{today ? currency(todayCashReal) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Efectivo</span><strong className="stat-value">{today ? currency(today.cash_total) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Tarjeta</span><strong className="stat-value">{today ? currency(today.card_total) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Transferencia</span><strong className="stat-value">{today ? currency(today.transfer_total) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Credito generado</span><strong className="stat-value" style={{ color: "var(--danger)" }}>{today ? currency(todayCreditGenerated) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Cobranza</span><strong className="stat-value">{today ? currency(todayCreditCollected) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Inversión en inventario (hoy)</span><strong className="stat-value">{today ? currency(today.inventory_restock_total || 0) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Facturas emitidas</span><strong className="stat-value">{today ? today.invoice_count : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Tickets</span><strong className="stat-value">{today ? today.ticket_count : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Ganancia</span><strong className="stat-value">{today ? currency(today.gross_profit) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Margen</span><strong className="stat-value">{today ? `${Number(today.gross_margin || 0).toFixed(2)}%` : "—"}</strong></div>
          </div>
        </div>

        {/* ── Historial de cajas ── */}
        <CashRegisterHistoryCard refreshKey={cashSession?.session_id ?? 0} token={token} />

        {/* ── Gráficas de rendimiento ── */}
        {!hasSalesReports ? (
          <div className="info-card" style={{ textAlign: "center", padding: "2rem 1rem", marginTop: "1rem" }}>
            <div style={{ fontSize: "2rem", marginBottom: "0.5rem" }}>📊</div>
            <p style={{ fontWeight: 700, fontSize: "1rem", margin: "0 0 0.35rem" }}>Gráficas de rendimiento</p>
            <p className="muted" style={{ margin: "0 0 1rem" }}>Disponible en planes Premium y Enterprise.</p>
            {isManagementRole(user?.role) ? <a href="/profile" className="button">Actualizar plan</a> : null}
          </div>
        ) : (
          <>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "1rem", marginTop: "1rem" }}>
          {/* Donut — Distribución de ingresos */}
          <div className="panel" style={{ flex: "1 1 260px", minWidth: 0 }}>
            <h3 style={{ margin: "0 0 0.75rem", fontSize: "0.95rem" }}>Distribución de ingresos hoy</h3>
            {!today ? (
              <p className="muted" style={{ textAlign: "center", paddingTop: "2rem", paddingBottom: "2rem" }}>Sin datos hoy</p>
            ) : (
              <ResponsiveContainer width="100%" height={240}>
                <PieChart>
                  <Pie
                    data={[
                      { name: "Efectivo", value: today.cash_total || 0 },
                      { name: "Tarjeta", value: today.card_total || 0 },
                      { name: "Transferencia", value: today.transfer_total || 0 },
                      { name: "Crédito", value: today.credit_generated || 0 },
                    ]}
                    cx="50%" cy="45%" innerRadius={52} outerRadius={80} dataKey="value"
                  >
                    {["#6366f1", "#22c55e", "#f59e0b", "#ec4899"].map((color, i) => (
                      <Cell key={i} fill={color} />
                    ))}
                  </Pie>
                  <Tooltip formatter={(v) => currency(Number(v))} />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            )}
          </div>
          {/* Right column */}
          <div style={{ flex: "2 1 340px", minWidth: 0, display: "flex", flexDirection: "column", gap: "1rem" }}>
            {/* Area — Tendencia */}
            <div className="panel" style={{ flex: 1 }}>
              <h3 style={{ margin: "0 0 0.75rem", fontSize: "0.95rem" }}>Tendencia de ventas (últimos 14 días)</h3>
              {history.length === 0 ? (
                <p className="muted" style={{ textAlign: "center", paddingTop: "2rem", paddingBottom: "2rem" }}>Sin historial</p>
              ) : (
                <ResponsiveContainer width="100%" height={200}>
                  <AreaChart data={sortedHistory.slice(-14)}>
                    <defs>
                      <linearGradient id="gradSales" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#6366f1" stopOpacity={0.25} />
                        <stop offset="95%" stopColor="#6366f1" stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="gradProfit" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#22c55e" stopOpacity={0.25} />
                        <stop offset="95%" stopColor="#22c55e" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(128,128,128,0.15)" />
                    <XAxis dataKey="cut_date" tickFormatter={(l) => shortDate(String(l))} tick={{ fontSize: 11, fill: "#9ca3af" }} />
                    <YAxis tickFormatter={(v) => `${(Number(v) / 1000).toFixed(0)}k`} tick={{ fontSize: 11, fill: "#9ca3af" }} width={42} />
                    <Tooltip formatter={(v) => currency(Number(v))} labelFormatter={(l) => shortDate(String(l))} />
                    <Legend />
                    <Area type="monotone" dataKey="total_day" name="Ventas" stroke="#6366f1" fill="url(#gradSales)" strokeWidth={2} dot={false} />
                    <Area type="monotone" dataKey="gross_profit" name="Ganancia" stroke="#22c55e" fill="url(#gradProfit)" strokeWidth={2} dot={false} />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </div>
            {/* Bar — Margen */}
            <div className="panel" style={{ flex: 1 }}>
              <h3 style={{ margin: "0 0 0.75rem", fontSize: "0.95rem" }}>Margen bruto por corte (%)</h3>
              {history.length === 0 ? (
                <p className="muted" style={{ textAlign: "center", paddingTop: "2rem", paddingBottom: "2rem" }}>Sin historial</p>
              ) : (
                <ResponsiveContainer width="100%" height={200}>
                  <BarChart data={sortedHistory.slice(-10)}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(128,128,128,0.15)" />
                    <XAxis dataKey="cut_date" tickFormatter={(l) => shortDate(String(l))} tick={{ fontSize: 11, fill: "#9ca3af" }} />
                    <YAxis unit="%" tick={{ fontSize: 11, fill: "#9ca3af" }} width={40} />
                    <Tooltip formatter={(v) => `${Number(v).toFixed(2)}%`} labelFormatter={(l) => shortDate(String(l))} />
                    <Bar dataKey="gross_margin" name="Margen" radius={[4, 4, 0, 0]}>
                      {sortedHistory.slice(-10).map((entry, i) => (
                        <Cell key={i} fill={Number(entry.gross_margin) >= 30 ? "#22c55e" : Number(entry.gross_margin) >= 15 ? "#f59e0b" : "#ef4444"} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
            {/* Stat — Ticket promedio */}
            <div className="panel" style={{ flex: 1 }}>
              <h3 style={{ margin: "0 0 0.75rem", fontSize: "0.95rem" }}>Ticket promedio</h3>
              {!today || today.ticket_count === 0 ? (
                <p className="muted" style={{ textAlign: "center", paddingTop: "2rem", paddingBottom: "2rem" }}>Sin ventas registradas hoy</p>
              ) : (
                <div className="stat-card" style={{ textAlign: "center", padding: "1rem 0" }}>
                  <span className="stat-label">Total del día ÷ Tickets</span>
                  <strong className="stat-value" style={{ fontSize: "1.75rem" }}>{currency(today.total_day / today.ticket_count)}</strong>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Bar — Ventas por hora */}
        <div className="panel" style={{ marginTop: "1rem" }}>
          <h3 style={{ margin: "0 0 0.75rem", fontSize: "0.95rem" }}>Ventas por hora (hoy)</h3>
          {hourlySales.every((h) => h.total === 0) ? (
            <p className="muted" style={{ textAlign: "center", paddingTop: "2rem", paddingBottom: "2rem" }}>Sin ventas registradas hoy</p>
          ) : (
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={hourlySales}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(128,128,128,0.15)" />
                <XAxis dataKey="hour" tickFormatter={(h) => `${h}:00`} tick={{ fontSize: 10, fill: "#9ca3af" }} interval={1} />
                <YAxis tickFormatter={(v) => `${(Number(v) / 1000).toFixed(0)}k`} tick={{ fontSize: 11, fill: "#9ca3af" }} width={42} />
                <Tooltip formatter={(v) => currency(Number(v))} labelFormatter={(h) => `${h}:00 hrs`} />
                <Bar dataKey="total" name="Ventas" radius={[4, 4, 0, 0]}>
                  {hourlySales.map((entry, i) => (
                    <Cell key={i} fill={entry.total > 0 ? "#6366f1" : "rgba(148,163,184,0.25)"} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
          </>
        )}

        {previousComparableCut ? (
          <div className="info-card">
            {hasSalesReports ? (
              <>
                <h3 style={{ margin: "0 0 0.75rem", fontSize: "0.95rem" }}>Hoy vs. {shortDate(previousComparableCut.cut_date)}</h3>
                <ResponsiveContainer width="100%" height={200}>
                  <BarChart
                    data={[
                      { name: "Total del día", Hoy: today?.total_day || 0, Anterior: previousComparableCut.total_day },
                      { name: "Ganancia", Hoy: today?.gross_profit || 0, Anterior: previousComparableCut.gross_profit },
                    ]}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(128,128,128,0.15)" />
                    <XAxis dataKey="name" tick={{ fontSize: 11, fill: "#9ca3af" }} />
                    <YAxis tickFormatter={(v) => `${(Number(v) / 1000).toFixed(0)}k`} tick={{ fontSize: 11, fill: "#9ca3af" }} width={42} />
                    <Tooltip formatter={(v) => currency(Number(v))} />
                    <Legend />
                    <Bar dataKey="Anterior" name={shortDate(previousComparableCut.cut_date)} fill="#9ca3af" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="Hoy" name="Hoy" fill="#6366f1" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </>
            ) : null}
            <p>Comparado con {shortDate(previousComparableCut.cut_date)}: <strong>{totalComparison && totalComparison >= 0 ? "+" : ""}{currency(totalComparison || 0)}</strong> en total del dia.</p>
            <p>Diferencia en ganancia: <strong>{profitComparison && profitComparison >= 0 ? "+" : ""}{currency(profitComparison || 0)}</strong>.</p>
          </div>
        ) : (
          <div className="info-card">
            <p>No hay suficiente historico claro para mostrar comparacion diaria.</p>
          </div>
        )}
        <div className="info-card">
          <h3>Resumen de Cartera</h3>
          <div className="stats-grid">
            <div className="stat-card"><span className="stat-label">Generado Hoy</span><strong className="stat-value">{today ? currency(todayCreditGenerated) : "—"}</strong></div>
            <div className="stat-card"><span className="stat-label">Cobrado Hoy</span><strong className="stat-value">{today ? currency(todayCreditCollected) : "—"}</strong></div>
          </div>
        </div>
      </div>

      {/* ── Panel 2: Histórico de cortes ── */}
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>Histórico de cortes</h2>
            <p className="muted">Filtro actual por usuario: {activeUserName}</p>
          </div>
          {!isCashier ? (
            <div className="inline-actions">
              <a href={grossProfitPath} className="button ghost" style={{ textDecoration: "none" }}>
                Ver Utilidad Bruta →
              </a>
              <button className="button ghost" disabled={exporting !== ""} onClick={() => exportExcel("daily")} type="button">
                {exporting === "daily" ? "Exportando..." : "Exportar corte diario"}
              </button>
              <button className="button ghost" disabled={exporting !== ""} onClick={() => exportExcel("monthly")} type="button">
                {exporting === "monthly" ? "Exportando..." : "Exportar corte mensual"}
              </button>
            </div>
          ) : null}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "flex-end" }}>
          <label style={{ display: "flex", flexDirection: "column", minWidth: 140, flex: 1 }}>
            <span className="muted" style={{ fontSize: "0.92rem", marginBottom: "0.35rem" }}>Fecha</span>
            <input type="date" value={filters.date} onChange={(e) => setFilters({ ...filters, date: e.target.value })} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", minWidth: 140, flex: 1 }}>
            <span className="muted" style={{ fontSize: "0.92rem", marginBottom: "0.35rem" }}>Desde</span>
            <input type="date" value={filters.date_from} onChange={(e) => setFilters({ ...filters, date_from: e.target.value })} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", minWidth: 140, flex: 1 }}>
            <span className="muted" style={{ fontSize: "0.92rem", marginBottom: "0.35rem" }}>Hasta</span>
            <input type="date" value={filters.date_to} onChange={(e) => setFilters({ ...filters, date_to: e.target.value })} />
          </label>
          {!isCashier ? (
            <label style={{ display: "flex", flexDirection: "column", minWidth: 140, flex: 1 }}>
              <span className="muted" style={{ fontSize: "0.92rem", marginBottom: "0.35rem" }}>Usuario</span>
              <select value={filters.user_id} onChange={(e) => setFilters({ ...filters, user_id: e.target.value })}>
                <option value="">Todos</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>{u.full_name}</option>
                ))}
              </select>
            </label>
          ) : null}
          <label style={{ display: "flex", flexDirection: "column", minWidth: 140, flex: 1 }}>
            <span className="muted" style={{ fontSize: "0.92rem", marginBottom: "0.35rem" }}>Mes</span>
            <input type="month" value={filters.month} onChange={(e) => setFilters({ ...filters, month: e.target.value })} />
          </label>
          <div className="inline-actions" style={{ alignSelf: "flex-end" }}>
            <button className="button" onClick={applyFilters} type="button">Aplicar filtros</button>
            <button className="button ghost" onClick={resetFilters} type="button">Limpiar</button>
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Ingresos</th>
                <th>Efectivo neto</th>
                <th>Efectivo</th>
                <th>Tarjeta</th>
                <th>Credito generado</th>
                <th>Cobranza</th>
                <th>Transferencia</th>
                <th>Inversión en inventario</th>
                <th>Facturas</th>
                <th>Ganancia</th>
              </tr>
            </thead>
            <tbody>
              {history.map((cut) => (
                <tr key={`${cut.cut_date}-${cut.month || "day"}`}>
                  <td>{cut.month || shortDate(cut.cut_date)}</td>
                  <td>{currency(cut.total_day)}</td>
                  <td>{currency(cut.cash_real ?? 0)}</td>
                  <td>{currency(cut.cash_total)}</td>
                  <td>{currency(cut.card_total)}</td>
                  <td>{currency(cut.credit_generated ?? cut.credit_total)}</td>
                  <td>{currency(cut.credit_collected || 0)}</td>
                  <td>{currency(cut.transfer_total)}</td>
                  <td>{currency(cut.inventory_restock_total || 0)}</td>
                  <td>{cut.invoice_count}</td>
                  <td>{currency(cut.gross_profit)}</td>
                </tr>
              ))}
              {history.length === 0 ? (
                <tr>
                  <td className="muted" colSpan={11}>No hay cortes para los filtros seleccionados.</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Panel 3: Historial de Cortes de Caja ── */}
      {!isCashier ? (
        <div className="panel">
          <div className="panel-header">
            <div>
              <h2>Historial de Cortes de Caja</h2>
              <p className="muted">Registro de conteos de caja y cortes manuales con trazabilidad por usuario.</p>
            </div>
          </div>
          <div style={{ marginBottom: "1rem" }}>
            <label style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <span className="muted" style={{ fontSize: "0.92rem", whiteSpace: "nowrap" }}>Tipo:</span>
              <select
                value={cashCutFilter}
                onChange={(e) => setCashCutFilter(e.target.value as CashCutFilter)}
                style={{ maxWidth: 200 }}
              >
                <option value="all">Todos</option>
                <option value="cash">Corte de caja</option>
                <option value="manual">Corte manual</option>
              </select>
            </label>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Tipo</th>
                  <th>Efectivo contado</th>
                  <th>Diferencia</th>
                  <th>Registrado por</th>
                  <th>Notas</th>
                </tr>
              </thead>
              <tbody>
                {filteredManualCuts.map((cut) => (
                  <tr key={cut.id}>
                    <td>{shortDate(cut.cut_date)}</td>
                    <td>{cut.cash_counted_total != null ? "Corte de caja" : "Corte manual"}</td>
                    <td>{cut.cash_counted_total != null ? currency(cut.cash_counted_total) : "-"}</td>
                    <td><DiffCell diff={cut.cash_difference} /></td>
                    <td>{cut.performed_by_name_snapshot}</td>
                    <td>{cut.notes && cut.notes.length > 60 ? `${cut.notes.slice(0, 60)}…` : (cut.notes || "-")}</td>
                  </tr>
                ))}
                {filteredManualCuts.length === 0 ? (
                  <tr>
                    <td className="muted" colSpan={6}>No hay registros para el filtro seleccionado.</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

    </section>

    {showCashCount ? (
      <div
        className="modal-backdrop"
        onClick={(e) => { if (e.target === e.currentTarget) closeCashCount(); }}
      >
        <div className="modal-card" style={{ width: "min(860px, 96vw)", maxHeight: "min(92vh, 900px)" }}>
          <div className="panel-header" style={{ marginBottom: "1rem" }}>
            <div>
              <h2 style={{ margin: 0 }}>🪙 Conteo de Caja</h2>
              <p className="muted" style={{ margin: 0 }}>Cuenta el dinero físico en caja y compara con lo registrado en el POS</p>
            </div>
            <button className="button ghost" onClick={closeCashCount} type="button">✕ Cerrar</button>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "1.5rem" }}>
            <div>
              <p style={{ fontWeight: 600, marginBottom: "0.5rem", marginTop: 0 }}>Billetes</p>
              <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                {BILL_DENOMINATIONS.map((d) => {
                  const qty = denominations[String(d)] || 0;
                  const subtotal = qty * d;
                  return (
                    <div key={d} style={{ display: "grid", gridTemplateColumns: "60px 1fr 70px", alignItems: "center", gap: "0.5rem" }}>
                      <span style={{ fontWeight: 500 }}>{formatDenomination(d)}</span>
                      <input
                        min={0}
                        type="number"
                        value={qty}
                        onChange={(e) => {
                          const val = e.target.value === "" ? 0 : Math.max(0, parseInt(e.target.value, 10) || 0);
                          setDenominations({ ...denominations, [String(d)]: val });
                        }}
                        onFocus={(e) => e.target.select()}
                      />
                      <span className="muted" style={{ textAlign: "right" }}>{currency(subtotal)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
            <div>
              <p style={{ fontWeight: 600, marginBottom: "0.5rem", marginTop: 0 }}>Monedas</p>
              <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                {COIN_DENOMINATIONS.map((d) => {
                  const qty = denominations[String(d)] || 0;
                  const subtotal = qty * d;
                  return (
                    <div key={d} style={{ display: "grid", gridTemplateColumns: "60px 1fr 70px", alignItems: "center", gap: "0.5rem" }}>
                      <span style={{ fontWeight: 500 }}>{formatDenomination(d)}</span>
                      <input
                        min={0}
                        type="number"
                        value={qty}
                        onChange={(e) => {
                          const val = e.target.value === "" ? 0 : Math.max(0, parseInt(e.target.value, 10) || 0);
                          setDenominations({ ...denominations, [String(d)]: val });
                        }}
                        onFocus={(e) => e.target.select()}
                      />
                      <span className="muted" style={{ textAlign: "right" }}>{currency(subtotal)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="info-card">
            <div style={{ display: "flex", flexWrap: "wrap", gap: "1rem" }}>
              <div className="stat-card" style={{ minWidth: 180, flex: "1 1 180px" }}>
                <span className="stat-label">Total contado</span>
                <strong className="stat-value">{currency(cashCountedTotal)}</strong>
              </div>
              <div className="stat-card" style={{ minWidth: 180, flex: "1 1 180px" }}>
                <span className="stat-label">Efectivo esperado (POS)</span>
                <strong className="stat-value">{currency(expectedCash)}</strong>
                <span className="muted">Incluye fondo inicial de {currency(Number(today?.opening_cash ?? 0))}</span>
              </div>
              <div className="stat-card" style={{ minWidth: 180, flex: "1 1 180px" }}>
                <span className="stat-label">Diferencia</span>
                <strong
                  className="stat-value"
                  style={{
                    color: cashDifference === 0
                      ? "var(--ankode-green)"
                      : cashDifference > 0
                        ? "var(--warning)"
                        : "var(--danger)"
                  }}
                >
                  {cashDifference === 0
                    ? `${currency(0)} ✅ Cuadra`
                    : cashDifference > 0
                      ? `+${currency(cashDifference)} ⚠️ Sobrante`
                      : `${currency(cashDifference)} ❌ Faltante`}
                </strong>
              </div>
            </div>
          </div>

          <div className="inline-actions" style={{ marginTop: "1rem" }}>
            <button className="button" disabled={savingCashCount} onClick={saveCashCount} type="button">
              {savingCashCount ? "Guardando..." : "💾 Guardar conteo"}
            </button>
          </div>
          {cashCountSuccess ? <p className="success-text" style={{ marginTop: "0.5rem" }}>{cashCountSuccess}</p> : null}
          {/* Optional follow-up: the count is already saved either way. */}
          {cashCountSuccess && cashSession ? (
            <div className="inline-actions" style={{ marginTop: "0.5rem" }}>
              <button className="button ghost" onClick={() => { closeCashCount(); openCloseRegisterDialog(); }} type="button">
                Cerrar también la caja
              </button>
            </div>
          ) : null}
        </div>
      </div>
    ) : null}

    {showCloseRegister ? (
      <div
        className="modal-backdrop"
        onClick={(e) => { if (e.target === e.currentTarget && !closingRegister) setShowCloseRegister(false); }}
      >
        <div aria-labelledby="close-register-title" aria-modal="true" className="modal-card" role="dialog" style={{ width: "min(420px, 96vw)" }}>
          <h3 id="close-register-title">Cerrar caja</h3>
          {cashSession ? (
            <p className="muted">
              Abierta por {cashSession.opened_by_name || "—"} el {formatMexicoCityDate(sessionDate(cashSession.opened_at))} a las{" "}
              {formatSessionTime(cashSession.opened_at)} con fondo de {currency(cashSession.opening_amount)}.
            </p>
          ) : null}
          <label>
            Efectivo contado al cerrar (opcional)
            <input
              inputMode="decimal"
              min={0}
              onChange={(e) => setClosingAmountInput(e.target.value)}
              placeholder="$0.00"
              step="0.01"
              type="number"
              value={closingAmountInput}
            />
          </label>
          <label>
            Nota (opcional)
            <textarea maxLength={500} onChange={(e) => setClosingNotes(e.target.value)} rows={3} value={closingNotes} />
          </label>
          {closeRegisterError ? <p className="error-text" role="alert">{closeRegisterError}</p> : null}
          <div className="inline-actions">
            <button className="button" disabled={closingRegister} onClick={handleCloseCashRegister} type="button">
              {closingRegister ? "Cerrando..." : "Confirmar cierre"}
            </button>
            <button className="button ghost" disabled={closingRegister} onClick={() => setShowCloseRegister(false)} type="button">
              Cancelar
            </button>
          </div>
        </div>
      </div>
    ) : null}
    </>
  );
}
