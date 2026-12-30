import { Fragment, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { apiRequest } from "../api/client";
import { useAuth } from "../context/AuthContext";
import type { CompanyProfile, DebtorSuggestion, MedicalPrescription, PrescriptionCheckoutRequest, Product, Sale, SaleDetail, SaleReceipt, Supplier } from "../types";
import { currency, shortDate, shortDateTime } from "../utils/format";
import { roundMoney, sumLines } from "../utils/money";
import { escapeHtml, printHtmlDocument, THERMAL_PRINTABLE_WIDTH_MM, THERMAL_PRINTABLE_LEFT_OFFSET_MM } from "../utils/print";
import { connectQz, isQzConnected, printTicketViaQz } from "../utils/qzTray";
import { getPaymentMethodLabel, getSaleTypeLabel, translateErrorMessage } from "../utils/uiLabels";
import { canApplyDiscount, hasAnyRole, isCashierRole, isManagementRole, ROLE_ADMIN, ROLE_MANAGER, ROLE_SUPERUSER } from "../utils/roles";
import SaleReturnModal from "../components/SaleReturnModal";
import { RegisteredSaleNotice, SaleConflictNotice } from "../components/SaleRetryNotices";
import { createSaleKey, getSaleConflict, getSaleErrorMessage, type RegisteredSale } from "../utils/saleRetry";
import { resolveProductImageUrl } from "../utils/assets";
import { canUseCreditCollections, canUseExpiryDate, controlsStock, getDefaultUnitForPosType } from "../utils/pos";
import { getCatalogScopeFromPath, getCatalogScopeLabel, getCatalogTypeFromScope } from "../utils/navigation";
import { useCfdiAddon } from "../hooks/useCfdiAddon";
import { SALE_UNITS, isIntegerUnit, getSubUnitsForBaseUnit, type SaleUnit } from "../constants/saleUnits";

const AUTO_IEPS_CATEGORIES = new Set(["dulces", "refrescos", "botanas", "cigarros", "alcohol"]);

interface KitItem {
  id: number;
  product_id: number;
  quantity: number;
  product_name: string;
  product_sku: string | null;
  product_price: number;
  product_cost: number;
  product_status: string;
  unidad_de_venta: string | null;
}

interface Kit {
  id: number;
  business_id: number;
  sku: string | null;
  name: string;
  description: string | null;
  price_mode: "fixed" | "calculated";
  fixed_price: number | null;
  discount_pct: number;
  effective_price?: number | null;
  active: boolean;
  item_count?: number;
  items?: KitItem[];
  created_at?: string;
  updated_at?: string;
}

interface CartProductItem {
  type: "product";
  product: Product;
  quantity: number;
  prescriptionItemId?: number | null;
  displayUnit?: string | null;
  displayQuantity?: number | null;
}

interface CartKitItem {
  type: "kit";
  kit: Kit;
  quantity: number;
}

type CartItem = CartProductItem | CartKitItem;

interface QuickProductFormState {
  name: string;
  reason: string;
  price: string;
  cost_price: string;
  porcentaje_ganancia: string;
  unidad_de_venta: SaleUnit | "";
  stock: string;
  category: string;
  barcode: string;
  barcode_manually_edited: boolean;
  supplier_name: string;
  supplier_phone: string;
  supplier_whatsapp: string;
  supplier_email: string;
  supplier_observations: string;
  lot_number: string;
  expires_at: string;
}

interface QuickSupplierTouchedState {
  supplier_phone: boolean;
  supplier_whatsapp: boolean;
  supplier_email: boolean;
  supplier_observations: boolean;
}

function normalizeScannerCode(value: string) {
  return value.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/g, "").trim();
}

const emptyInvoiceData = {
  company_rfc: "",
  company_name: "",
  company_tax_regime: "",
  company_address: "",
  client_rfc: "",
  client_name: "",
  client_email: "",
  client_phone: "",
  cfdi_use: "G03",
  client_tax_regime: "616"
};

const emptyQuickProduct: QuickProductFormState = {
  name: "",
  reason: "",
  price: "",
  cost_price: "",
  porcentaje_ganancia: "",
  unidad_de_venta: "",
  stock: "",
  category: "",
  barcode: "",
  barcode_manually_edited: false,
  supplier_name: "",
  supplier_phone: "",
  supplier_whatsapp: "",
  supplier_email: "",
  supplier_observations: "",
  lot_number: "",
  expires_at: ""
};

const emptyQuickSupplierTouched: QuickSupplierTouchedState = {
  supplier_phone: false,
  supplier_whatsapp: false,
  supplier_email: false,
  supplier_observations: false
};

function getResolvedSaleUnit(unit?: string | null) {
  return (unit || "pieza") as SaleUnit;
}

function hasMoreThanThreeDecimals(value: number) {
  return Math.abs(value * 1000 - Math.round(value * 1000)) > 1e-3;
}

function hasMoreThanFiveDecimals(value: number) {
  return Math.abs(value * 100000 - Math.round(value * 100000)) > 1e-3;
}

function roundQuantity(value: number) {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

function validateQuantityByUnit(value: number, unit: SaleUnit, label: string) {
  if (Number.isNaN(value) || value < 0) {
    throw new Error(`${label} debe ser numérico y válido`);
  }
  if (isIntegerUnit(unit) && !Number.isInteger(value)) {
    throw new Error(`${label} debe ser entero para ${unit}`);
  }
  if (!isIntegerUnit(unit) && hasMoreThanThreeDecimals(value)) {
    throw new Error(`${label} solo acepta hasta 3 decimales para ${unit}`);
  }
}

function recalculatePrice(costPrice: string, gainPercentage: string) {
  const cost = Number(costPrice);
  const gain = Number(gainPercentage);
  if (!Number.isFinite(cost) || !Number.isFinite(gain)) {
    return "";
  }
  return String(Math.round((cost * (1 + gain / 100) + Number.EPSILON) * 100000) / 100000);
}

function recalculateGain(costPrice: string, price: string) {
  const cost = Number(costPrice);
  const publicPrice = Number(price);
  if (!Number.isFinite(cost) || cost <= 0 || !Number.isFinite(publicPrice)) {
    return "";
  }
  return String(Math.round((((publicPrice / cost) - 1) * 100 + Number.EPSILON) * 1000) / 1000);
}

function formatSaleQuantity(quantity: number, unit?: string | null) {
  const resolvedUnit = getResolvedSaleUnit(unit);
  if (isIntegerUnit(resolvedUnit)) {
    return `${Math.trunc(quantity)} ${resolvedUnit}`;
  }
  return `${quantity.toFixed(3)} ${resolvedUnit}`;
}

function focusNextInputOnEnter(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "Enter" || event.target instanceof HTMLTextAreaElement) {
    return;
  }
  const container = event.currentTarget;
  const focusable = Array.from(container.querySelectorAll<HTMLElement>("input, select, textarea, button"))
    .filter((element) => !element.hasAttribute("disabled") && element.tabIndex !== -1);
  const currentIndex = focusable.indexOf(event.target as HTMLElement);
  if (currentIndex === -1) {
    return;
  }
  event.preventDefault();
  focusable[currentIndex + 1]?.focus();
}

function getKitEffectivePrice(kit: Kit): number {
  if (kit.price_mode === "fixed") return Number(kit.fixed_price ?? 0);
  if (!kit.items?.length) return 0;
  const base = kit.items.reduce((acc, i) => acc + Number(i.product_price) * Number(i.quantity), 0);
  return Math.round(base * (1 - Number(kit.discount_pct || 0) / 100) * 100) / 100;
}

export function SalesPage() {
  const { token, user } = useAuth();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const defaultSaleUnit = getDefaultUnitForPosType();
  const catalogScope = getCatalogScopeFromPath(location.pathname);
  const catalogType = getCatalogTypeFromScope(catalogScope);
  const salesTitle = catalogScope ? `Ventas · ${getCatalogScopeLabel(catalogScope)}` : "Ventas";
  const [products, setProducts] = useState<Product[]>([]);
  const [recentSales, setRecentSales] = useState<Sale[]>([]);
  const [recentUserProducts, setRecentUserProducts] = useState<Product[]>([]);
  const [profile, setProfile] = useState<CompanyProfile | null>(null);
  const [categories, setCategories] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [cart, setCart] = useState<CartItem[]>([]);
  const [cartQuantityDrafts, setCartQuantityDrafts] = useState<Record<number, string>>({});
  const [cartInputUnit, setCartInputUnit] = useState<Record<number, string>>({});
  const [kitQuantityDrafts, setKitQuantityDrafts] = useState<Record<number, string>>({});
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "card" | "credit" | "transfer">("cash");
  const [saleType, setSaleType] = useState<"ticket" | "invoice">("ticket");
  const [requiresAdministrativeInvoice, setRequiresAdministrativeInvoice] = useState(false);
  const { cfdiAddonActive } = useCfdiAddon();
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerNameInput, setCustomerNameInput] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [clientBalance, setClientBalance] = useState<{
    credit_limit: number | null;
    credit_days: number;
    deuda_total: number;
    ventas_pendientes: number;
  } | null>(null);
  const [debtorSuggestions, setDebtorSuggestions] = useState<DebtorSuggestion[]>([]);
  const [initialPayment, setInitialPayment] = useState("0");
  const [cashReceived, setCashReceived] = useState("");
  const [lastReceipt, setLastReceipt] = useState<SaleReceipt | null>(null);
  const [lastSale, setLastSale] = useState<Sale | null>(null);
  const [lastSaleItems, setLastSaleItems] = useState<CartItem[]>([]);
  const [invoiceData, setInvoiceData] = useState(emptyInvoiceData);
  const [showQuickAddModal, setShowQuickAddModal] = useState(false);
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [confirmSaleLoading, setConfirmSaleLoading] = useState(false);
  const [checkoutError, setCheckoutError] = useState("");
  const [saleConflict, setSaleConflict] = useState<RegisteredSale | null>(null);
  const [registeredSale, setRegisteredSale] = useState<RegisteredSale | null>(null);
  const [cfdiStampError, setCfdiStampError] = useState<string | null>(null);
  const [invoiceClients, setInvoiceClients] = useState<Array<{ id: number; name: string; phone: string | null; email: string | null; tax_id: string | null }>>([]);
  const [invoiceClientMode, setInvoiceClientMode] = useState<"select" | "manual">("manual");
  const [expandedSaleId, setExpandedSaleId] = useState<number | null>(null);
  const [expandedSaleDetail, setExpandedSaleDetail] = useState<SaleDetail | null>(null);
  const [loadingExpandedDetail, setLoadingExpandedDetail] = useState(false);
  const [quickProductForm, setQuickProductForm] = useState<QuickProductFormState>({ ...emptyQuickProduct, unidad_de_venta: defaultSaleUnit, stock: "0" });
  const [quickSupplierOptions, setQuickSupplierOptions] = useState<Supplier[]>([]);
  const [quickSupplierTouched, setQuickSupplierTouched] = useState<QuickSupplierTouchedState>(emptyQuickSupplierTouched);
  const [quickProductError, setQuickProductError] = useState("");
  const [quickProductSaving, setQuickProductSaving] = useState(false);
  const [scannerFeedback, setScannerFeedback] = useState("");
  const [scannerSelectionId, setScannerSelectionId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<"products" | "kits">("products");
  const [kits, setKits] = useState<Kit[]>([]);
  const [kitSearch, setKitSearch] = useState("");
  const [prescriptionSeedId, setPrescriptionSeedId] = useState<number | null>(Number(searchParams.get("prescription_id") || 0) || null);
  const [checkoutRequestId, setCheckoutRequestId] = useState<number | null>(Number(searchParams.get("checkout_request_id") || 0) || null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const debtorSuggestionRequestRef = useRef(0);
  const saleKeyRef = useRef("");
  const checkoutAlertRef = useRef<HTMLDivElement | null>(null);

  // Carrito vacio = otro cobro. Conservar la llave le devolveria la venta anterior al siguiente cliente.
  useEffect(() => {
    if (cart.length > 0) return;
    saleKeyRef.current = "";
    setCheckoutError("");
    setSaleConflict(null);
  }, [cart.length]);

  useEffect(() => {
    if (checkoutError || saleConflict) checkoutAlertRef.current?.scrollIntoView({ block: "nearest" });
  }, [checkoutError, saleConflict]);

  function getDebtorSelectionLabel(suggestion: DebtorSuggestion) {
    return suggestion.selection_label || (suggestion.customer_phone ? `${suggestion.customer_name} · ${suggestion.customer_phone}` : suggestion.customer_name);
  }

  function normalizeDebtorSuggestionText(value: string) {
    return String(value || "")
      .toLowerCase()
      .replace(/·|�/g, "|")
      .replace(/\s+/g, " ")
      .trim();
  }

  function normalizeDebtorPhoneDigits(value: string | null | undefined) {
    return String(value || "").replace(/\D/g, "");
  }

  function findMatchingDebtorSuggestion(value: string) {
    const normalizedValue = normalizeDebtorSuggestionText(value);
    const normalizedValueDigits = normalizeDebtorPhoneDigits(value);
    if (!normalizedValue) {
      return null;
    }
    return debtorSuggestions.find((suggestion) => {
      const normalizedName = normalizeDebtorSuggestionText(suggestion.customer_name || "");
      const normalizedPhone = normalizeDebtorPhoneDigits(suggestion.customer_phone);
      const normalizedLabel = normalizeDebtorSuggestionText(getDebtorSelectionLabel(suggestion));
      const normalizedNamePhone = normalizeDebtorSuggestionText(
        suggestion.customer_phone ? `${suggestion.customer_name} | ${suggestion.customer_phone}` : suggestion.customer_name
      );
      if (normalizedLabel === normalizedValue || normalizedName === normalizedValue || normalizedNamePhone === normalizedValue) {
        return true;
      }
      if (normalizedPhone && normalizedValueDigits && normalizedPhone === normalizedValueDigits && normalizedName) {
        return true;
      }
      if (normalizedName && normalizedValue.startsWith(normalizedName) && normalizedPhone && normalizedValueDigits === normalizedPhone) {
        return true;
      }
      return false;
    }) || null;
  }

  async function loadProducts(term = "") {
    if (!token) return;
    const params = new URLSearchParams({ activeOnly: "true" });
    if (catalogScope) {
      params.set("catalog_scope", catalogScope);
    }
    const trimmedTerm = term.trim();
    if (trimmedTerm) {
      params.set("search", trimmedTerm);
    } else {
      params.set("page", "1");
      params.set("pageSize", "10");
    }
    const response = await apiRequest<Product[] | { items: Product[] }>(`/products?${params.toString()}`, { token });
    setProducts(Array.isArray(response) ? response : response.items);
  }

  async function loadKits(term = "") {
    if (!token) return;
    const params = new URLSearchParams({ activeOnly: "true" });
    if (term.trim()) params.set("search", term.trim());
    const response = await apiRequest<Kit[]>(`/kits?${params.toString()}`, { token });
    setKits(Array.isArray(response) ? response : []);
  }

  async function loadRecentSales() {
    if (!token) return;
    const response = await apiRequest<Sale[]>("/sales/recent", { token });
    setRecentSales(response);
  }

  async function loadRecentUserProducts() {
    if (!token) return;
    try {
      const response = await apiRequest<Product[]>("/sales/recent-products", { token });
      setRecentUserProducts(response);
    } catch {
      setRecentUserProducts([]);
    }
  }

  async function fetchExpandedSaleDetail(saleId: number) {
    if (!token) return;
    setLoadingExpandedDetail(true);
    try {
      const response = await apiRequest<SaleDetail>(`/sales/${saleId}`, { token });
      setExpandedSaleDetail(response);
    } catch {
      setExpandedSaleDetail(null);
    } finally {
      setLoadingExpandedDetail(false);
    }
  }

  async function loadProfile() {
    if (!token) return;
    const response = await apiRequest<CompanyProfile>("/profile", { token });
    setProfile(response);
  }

  async function loadCategories(term = "") {
    if (!token) return;
    if (!isManagementRole(user?.role)) {
      setCategories([]);
      return;
    }
    const params = new URLSearchParams();
    if (term.trim()) {
      params.set("search", term.trim());
    }
    if (catalogScope) {
      params.set("catalog_scope", catalogScope);
    }
    const response = await apiRequest<string[]>(`/products/categories?${params.toString()}`, { token });
    setCategories(response);
  }

  async function loadSupplierOptions(term = "") {
    if (!token) return;
    if (!isManagementRole(user?.role)) {
      setQuickSupplierOptions([]);
      return;
    }
    const params = new URLSearchParams();
    if (term.trim()) {
      params.set("search", term.trim());
    }
    const response = await apiRequest<Supplier[]>(`/products/suppliers?${params.toString()}`, { token });
    setQuickSupplierOptions(response);
  }

  async function loadDebtorSuggestions(term = "", requestId?: number) {
    if (!token || !term.trim()) {
      setDebtorSuggestions([]);
      return;
    }
    const params = new URLSearchParams({ search: term.trim() });
    const [debtorResponse, catalogResponse] = await Promise.all([
      apiRequest<DebtorSuggestion[]>(`/credit-collections/suggestions?${params.toString()}`, { token }),
      apiRequest<Array<{ id: number; name: string; phone: string | null }>>(`/catalog-clients?${params.toString()}`, { token }).catch(() => [] as Array<{ id: number; name: string; phone: string | null }>)
    ]);
    if (requestId !== undefined && debtorSuggestionRequestRef.current !== requestId) {
      return;
    }
    const catalogIdMap = new Map(
      catalogResponse.map((c) => [`${c.name.trim().toLowerCase()}::${String(c.phone || "").replace(/\D/g, "")}`, c.id])
    );
    const existingKeys = new Set(
      debtorResponse.map((d) => `${String(d.customer_name || "").trim().toLowerCase()}::${String(d.customer_phone || "").replace(/\D/g, "")}`)
    );
    const enrichedDebtorResponse = debtorResponse.map((d) => {
      const key = `${String(d.customer_name || "").trim().toLowerCase()}::${String(d.customer_phone || "").replace(/\D/g, "")}`;
      return { ...d, catalog_id: catalogIdMap.get(key) };
    });
    const catalogAsSuggestions: DebtorSuggestion[] = catalogResponse
      .filter((c) => !existingKeys.has(`${c.name.trim().toLowerCase()}::${String(c.phone || "").replace(/\D/g, "")}`))
      .map((c) => ({
        customer_name: c.name,
        customer_phone: c.phone || null,
        sale_count: 0,
        pending_balance: 0,
        selection_label: c.phone ? `${c.name} · ${c.phone}` : c.name,
        catalog_id: c.id
      }));
    setDebtorSuggestions([...enrichedDebtorResponse, ...catalogAsSuggestions]);
  }

  async function loadClientBalance(catalogId: number) {
    if (!token) return;
    try {
      const balance = await apiRequest<{
        credit_limit: number | null;
        credit_days: number;
        deuda_total: number;
        ventas_pendientes: number;
      }>(`/catalog-clients/${catalogId}/balance`, { token });
      setClientBalance(balance);
    } catch {
      setClientBalance(null);
    }
  }

  function resetSaleForm() {
    setCart([]);
    setCartQuantityDrafts({});
    setKitQuantityDrafts({});
    setSearch("");
    setScannerFeedback("");
    setScannerSelectionId(null);
    setPaymentMethod("cash");
    setSaleType("ticket");
    setCustomerName("");
    setCustomerNameInput("");
    setCustomerPhone("");
    setDebtorSuggestions([]);
    setClientBalance(null);
    setInitialPayment("0");
    setCashReceived("");
    setRequiresAdministrativeInvoice(false);
    setWarnings([]);
    setCfdiStampError(null);
    setInvoiceClientMode("manual");
    setCartDiscountType("");
    setCartDiscountValue("");
    setInvoiceData({
      ...emptyInvoiceData,
      company_rfc: profile?.fiscal_rfc || "",
      company_name: profile?.fiscal_business_name || "",
      company_tax_regime: profile?.fiscal_regime || "",
      company_address: profile?.fiscal_address || ""
    });
  }

  useEffect(() => {
    loadProducts().catch((loadError) => {
      setError(loadError instanceof Error ? loadError.message : "No fue posible cargar el catálogo");
    });
    loadKits().catch(() => undefined);
    loadRecentSales().catch((loadError) => {
      setError(loadError instanceof Error ? loadError.message : "No fue posible cargar las ventas recientes");
    });
    loadRecentUserProducts().catch(() => undefined);
    loadProfile().catch((loadError) => {
      setError(loadError instanceof Error ? loadError.message : "No fue posible cargar el perfil del negocio");
    });
    if (isManagementRole(user?.role)) {
      loadCategories().catch(() => setCategories([]));
    } else {
      setCategories([]);
    }
    if (token) {
      apiRequest<Array<{ id: number; name: string; phone: string | null; email: string | null; tax_id: string | null }>>("/catalog-clients", { token })
        .then(setInvoiceClients)
        .catch(() => setInvoiceClients([]));
    }
  }, [catalogScope, token, user?.role]);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  useEffect(() => {
    const delay = setTimeout(() => {
      loadProducts(search).catch((loadError) => {
        setError(loadError instanceof Error ? loadError.message : "No fue posible filtrar el catálogo");
      });
    }, 250);
    return () => clearTimeout(delay);
  }, [catalogScope, search, token]);

  useEffect(() => {
    const delay = setTimeout(() => {
      loadKits(kitSearch).catch(() => undefined);
    }, 250);
    return () => clearTimeout(delay);
  }, [kitSearch, token]);

  useEffect(() => {
    if (paymentMethod !== "credit") {
      setDebtorSuggestions([]);
      debtorSuggestionRequestRef.current += 1;
      return;
    }

    const timeout = setTimeout(() => {
      const requestId = debtorSuggestionRequestRef.current + 1;
      debtorSuggestionRequestRef.current = requestId;
      loadDebtorSuggestions(customerNameInput, requestId).catch(() => {
        if (debtorSuggestionRequestRef.current === requestId) {
          setDebtorSuggestions([]);
        }
      });
    }, 200);

    return () => clearTimeout(timeout);
  }, [customerNameInput, paymentMethod, token]);

  useEffect(() => {
    debtorSuggestionRequestRef.current += 1;
    setDebtorSuggestions([]);
    setCustomerName("");
    setCustomerNameInput("");
    setCustomerPhone("");
    setClientBalance(null);
  }, [token, user?.business_id]);

  useEffect(() => {
    if (paymentMethod !== "credit") setClientBalance(null);
  }, [paymentMethod]);

  useEffect(() => {
    if (!prescriptionSeedId) {
      return;
    }

    loadPrescriptionIntoCart(prescriptionSeedId).catch((loadError) => {
      setError(loadError instanceof Error ? loadError.message : "No fue posible cargar la receta en venta");
    });
  }, [prescriptionSeedId, token]);

  useEffect(() => {
    if (!checkoutRequestId) {
      return;
    }

    loadCheckoutRequestIntoCart(checkoutRequestId).catch((loadError) => {
      setError(loadError instanceof Error ? loadError.message : "No fue posible cargar la solicitud de cobro en venta");
    });
  }, [checkoutRequestId, token]);

  const [cartDiscountType, setCartDiscountType] = useState<"percentage" | "fixed" | "">("");
  const [cartDiscountValue, setCartDiscountValue] = useState("");

  const subtotal = useMemo(
    () => sumLines(cart.map((item) => ({
      price: item.type === "kit" ? getKitEffectivePrice(item.kit) : Number(item.product.effective_price ?? item.product.price),
      quantity: item.quantity
    }))),
    [cart]
  );

  const cartDiscountAmount = useMemo(() => {
    const val = Number(cartDiscountValue || 0);
    if (cartDiscountType === "percentage" && val > 0) return roundMoney(subtotal * val / 100);
    if (cartDiscountType === "fixed" && val > 0) return roundMoney(Math.min(val, subtotal));
    return 0;
  }, [cartDiscountType, cartDiscountValue, subtotal]);

  const total = useMemo(() => roundMoney(Math.max(0, subtotal - cartDiscountAmount)), [subtotal, cartDiscountAmount]);
  const invoiceTax = Math.round(((total * 0.16) + Number.EPSILON) * 100) / 100;
  const pendingBalance = Math.max(total - Number(initialPayment || 0), 0);
  const cashReceivedAmount = Number(cashReceived || 0);
  const cashChange = Math.max(cashReceivedAmount - total, 0);
  const hasFiscalProfile = Boolean(
    profile?.fiscal_rfc &&
    profile?.fiscal_business_name &&
    profile?.fiscal_regime &&
    profile?.fiscal_address
  );
  const canUseInvoice = cfdiAddonActive && hasFiscalProfile;
  const hasValidCashReceived = paymentMethod !== "cash"
    || (cashReceived.trim() !== "" && cashReceivedAmount > 0 && cashReceivedAmount >= total);
  const canQuickCreateProduct = isManagementRole(user?.role) || isCashierRole(user?.role);
  const requiresQuickCreateReason = isCashierRole(user?.role);
  const canUseCredit = canUseCreditCollections(user?.pos_type);
  const showLotExpiryInQuickAdd = canUseExpiryDate(user?.pos_type);
  const canAuthorizeReturn = hasAnyRole(user?.role, [ROLE_MANAGER, ROLE_ADMIN, ROLE_SUPERUSER]);
  const displayProducts = search.trim() ? products : (recentUserProducts.length > 0 ? recentUserProducts : products.slice(0, 9));

  useEffect(() => {
    setInvoiceData((current) => ({
      ...current,
      company_rfc: profile?.fiscal_rfc || "",
      company_name: profile?.fiscal_business_name || "",
      company_tax_regime: profile?.fiscal_regime || "",
      company_address: profile?.fiscal_address || ""
    }));
  }, [profile]);

  useEffect(() => {
    if (cfdiAddonActive !== null && !canUseInvoice && saleType === "invoice") {
      setSaleType("ticket");
    }
  }, [cfdiAddonActive, canUseInvoice, saleType]);

  useEffect(() => {
    if (!canUseCredit && paymentMethod === "credit") {
      setPaymentMethod("cash");
    }
  }, [canUseCredit, paymentMethod]);

  useEffect(() => {
    if (!showQuickAddModal) {
      return;
    }

    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = originalOverflow;
    };
  }, [showQuickAddModal]);

  useEffect(() => {
    const supplierName = quickProductForm.supplier_name.trim().toLowerCase();
    if (!supplierName) {
      return;
    }

    const matchedSupplier = quickSupplierOptions.find((supplier) => supplier.name.toLowerCase() === supplierName);
    if (!matchedSupplier) {
      return;
    }

    setQuickProductForm((current) => ({
      ...current,
      supplier_name: matchedSupplier.name,
      supplier_email: quickSupplierTouched.supplier_email ? current.supplier_email : matchedSupplier.email || "",
      supplier_phone: quickSupplierTouched.supplier_phone ? current.supplier_phone : matchedSupplier.phone || "",
      supplier_whatsapp: quickSupplierTouched.supplier_whatsapp ? current.supplier_whatsapp : matchedSupplier.whatsapp || "",
      supplier_observations: quickSupplierTouched.supplier_observations ? current.supplier_observations : matchedSupplier.observations || ""
    }));
  }, [quickProductForm.supplier_name, quickSupplierOptions, quickSupplierTouched]);

  function addToCart(product: Product) {
    if (product.status === "inactivo" || !product.is_active) {
      setError("Producto inactivo, contactar proveedor");
      return;
    }

    setCart((current) => {
      const existing = current.find((item) => item.type === "product" && item.product.id === product.id);
      if (existing) {
        const updatedItem = { ...existing, quantity: roundQuantity(existing.quantity + 1) };
        return [updatedItem, ...current.filter((item) => !(item.type === "product" && item.product.id === product.id))];
      }
      return [{ type: "product" as const, product, quantity: 1 }, ...current];
    });
    setScannerSelectionId(product.id);
  }

  async function addKitToCart(kit: Kit) {
    if (!token) return;
    let fullKit = kit;
    if (!kit.items) {
      try {
        fullKit = await apiRequest<Kit>(`/kits/${kit.id}`, { token });
      } catch {
        setError("No fue posible cargar los detalles del kit");
        return;
      }
    }
    setCart((current) => {
      const existing = current.find((item) => item.type === "kit" && item.kit.id === fullKit.id);
      if (existing) {
        return current.map((item) =>
          item.type === "kit" && item.kit.id === fullKit.id
            ? { ...item, quantity: item.quantity + 1 }
            : item
        );
      }
      return [{ type: "kit" as const, kit: fullKit, quantity: 1 }, ...current];
    });
  }

  function setKitQuantityDraft(kitId: number, value: string) {
    setKitQuantityDrafts((current) => ({ ...current, [kitId]: value }));
  }

  function clearKitQuantityDraft(kitId: number) {
    setKitQuantityDrafts((current) => {
      if (!Object.prototype.hasOwnProperty.call(current, kitId)) return current;
      const next = { ...current };
      delete next[kitId];
      return next;
    });
  }

  function getKitQuantityDraft(kitId: number, fallback: number) {
    return kitQuantityDrafts[kitId] ?? String(fallback);
  }

  function updateKitQuantity(kitId: number, quantity: number) {
    if (!Number.isFinite(quantity)) return;
    if (quantity <= 0) {
      setCart((current) => current.filter((item) => !(item.type === "kit" && item.kit.id === kitId)));
      return;
    }
    setCart((current) =>
      current.map((item) =>
        item.type === "kit" && item.kit.id === kitId ? { ...item, quantity: Math.round(quantity) } : item
      )
    );
  }

  async function loadPrescriptionIntoCart(prescriptionId: number) {
    if (!token) return;
    const prescription = await apiRequest<MedicalPrescription>(`/medical-prescriptions/${prescriptionId}`, { token });
    const nextWarnings: string[] = [];
    const seededCart: CartItem[] = [];

    // QA: a prescription can have zero items (a review-only visit that still
    // wants a billable sale — see clinicalService.js shouldSavePrescription).
    // Previously this silently left the cart empty with no explanation,
    // which combined with "Confirmar venta" being disabled while cart is
    // empty made it look like the whole flow was blocked. It isn't — there's
    // just nothing to seed automatically; the vet adds whatever should be
    // billed (e.g. a "Consulta"/revision service) manually below.
    if (prescription.status === "cancelled") {
      setPrescriptionSeedId(null);
      setWarnings(["Esta receta está cancelada: sus medicamentos no se pueden surtir."]);
      return;
    }

    if (prescription.items.length === 0) {
      nextWarnings.push("Esta receta no tiene medicamentos ligados. Agrega manualmente lo que quieras cobrar (por ejemplo, la consulta/revision).");
    }

    for (const item of prescription.items) {
      // Medicamento libre (sin producto de catalogo, incluye el texto libre
      // "fuera de catalogo" solo-para-impresion) — nada que buscar ni agregar
      // al carrito, no se puede vender lo que no existe como producto.
      if (item.product_id === null) {
        nextWarnings.push(`El medicamento recetado "${item.medication_name_snapshot}" es libre (sin producto de catalogo) y no se puede agregar a la venta.`);
        continue;
      }
      const pending = item.pending_quantity ?? item.quantity ?? 1;
      if (pending <= 0) {
        nextWarnings.push(`"${item.medication_name_snapshot}" ya se surtió completo en esta receta.`);
        continue;
      }
      try {
        const product = await apiRequest<Product>(`/products/${item.product_id}`, { token });
        seededCart.push({ type: "product" as const, product, quantity: pending, prescriptionItemId: item.id });
      } catch {
        nextWarnings.push(`El producto recetado "${item.medication_name_snapshot}" ya no existe o no esta disponible.`);
      }
    }

    if (seededCart.length) {
      setCart(seededCart);
    }
    if (nextWarnings.length) {
      setWarnings(nextWarnings);
    }
  }

  // Independiente de loadPrescriptionIntoCart (no la modifica) — orquesta el
  // seed desde la cola "Pasar a cobro": reusa loadPrescriptionIntoCart tal
  // cual para los medicamentos, y agrega aparte la linea de consulta (dato
  // que no vive en medical_prescriptions, solo en prescription_checkout_requests).
  async function loadCheckoutRequestIntoCart(checkoutRequestId: number) {
    if (!token) return;
    const request = await apiRequest<PrescriptionCheckoutRequest>(`/prescription-checkout-requests/${checkoutRequestId}`, { token });

    if (request.prescription_id) {
      await loadPrescriptionIntoCart(request.prescription_id);
    }

    if (request.charge_consultation) {
      try {
        const products = await apiRequest<Product[]>(`/products?search=${encodeURIComponent("SERV-CONSULTA")}&activeOnly=true`, { token });
        const consultationProduct = products.find((product) => product.sku?.toUpperCase() === "SERV-CONSULTA") || products[0] || null;
        if (consultationProduct) {
          const amount = request.consultation_amount ?? 0;
          const seededProduct: Product = { ...consultationProduct, price: amount, effective_price: amount };
          setCart((current) => [...current, { type: "product", product: seededProduct, quantity: 1 }]);
        } else {
          setWarnings((prev) => [...prev, "Producto de consulta no configurado para este negocio, contacta soporte."]);
        }
      } catch {
        setWarnings((prev) => [...prev, "No fue posible cargar el producto de consulta."]);
      }
    }
  }

  function openQuickAddModal() {
    const lastItem = cart[cart.length - 1];
    const suggestedCategory = (lastItem?.type === "product" ? lastItem.product.category : null) || categories[0] || "";
    setQuickProductForm({
      ...emptyQuickProduct,
      name: search.trim(),
      category: suggestedCategory,
      unidad_de_venta: defaultSaleUnit,
      stock: "0"
    });
    setQuickSupplierTouched(emptyQuickSupplierTouched);
    if (isManagementRole(user?.role)) {
      loadSupplierOptions().catch(() => setQuickSupplierOptions([]));
      loadCategories().catch(() => setCategories([]));
    } else {
      setQuickSupplierOptions([]);
      setCategories([]);
    }
    setQuickProductError("");
    setShowQuickAddModal(true);
  }

  function closeQuickAddModal() {
    setShowQuickAddModal(false);
    setQuickProductForm({ ...emptyQuickProduct, unidad_de_venta: defaultSaleUnit, stock: "0" });
    setQuickSupplierOptions([]);
    setQuickSupplierTouched(emptyQuickSupplierTouched);
    setQuickProductError("");
    setQuickProductSaving(false);
  }

  function handleQuickSupplierNameChange(value: string) {
    setQuickProductForm((current) => ({
      ...current,
      supplier_name: value,
      supplier_email: quickSupplierTouched.supplier_email ? current.supplier_email : "",
      supplier_phone: quickSupplierTouched.supplier_phone ? current.supplier_phone : "",
      supplier_whatsapp: quickSupplierTouched.supplier_whatsapp ? current.supplier_whatsapp : "",
      supplier_observations: quickSupplierTouched.supplier_observations ? current.supplier_observations : ""
    }));

    loadSupplierOptions(value).catch(() => setQuickSupplierOptions([]));
    const matchedSupplier = quickSupplierOptions.find((supplier) => supplier.name.toLowerCase() === value.trim().toLowerCase());
    if (!matchedSupplier) {
      return;
    }

    setQuickProductForm((current) => ({
      ...current,
      supplier_name: matchedSupplier.name,
      supplier_email: quickSupplierTouched.supplier_email ? current.supplier_email : matchedSupplier.email || "",
      supplier_phone: quickSupplierTouched.supplier_phone ? current.supplier_phone : matchedSupplier.phone || "",
      supplier_whatsapp: quickSupplierTouched.supplier_whatsapp ? current.supplier_whatsapp : matchedSupplier.whatsapp || "",
      supplier_observations: quickSupplierTouched.supplier_observations ? current.supplier_observations : matchedSupplier.observations || ""
    }));
  }

  function setCartQuantityDraft(productId: number, value: string) {
    setCartQuantityDrafts((current) => ({ ...current, [productId]: value }));
  }

  function clearCartQuantityDraft(productId: number) {
    setCartQuantityDrafts((current) => {
      if (!Object.prototype.hasOwnProperty.call(current, productId)) return current;
      const next = { ...current };
      delete next[productId];
      return next;
    });
  }

  function getCartQuantityDraft(productId: number, fallback: number) {
    return cartQuantityDrafts[productId] ?? String(fallback);
  }

  function updateQuantity(productId: number, quantity: number, displayUnit: string | null = null, displayQuantity: number | null = null) {
    if (!Number.isFinite(quantity)) {
      return;
    }
    if (quantity <= 0) {
      setCart((current) => current.filter((item) => !(item.type === "product" && item.product.id === productId)));
      return;
    }
    setCart((current) => {
      const target = current.find((item) => item.type === "product" && item.product.id === productId);
      if (!target || target.type !== "product") return current;
      const unit = getResolvedSaleUnit(target.product.unidad_de_venta);
      if (isIntegerUnit(unit) && !Number.isInteger(quantity)) {
        return current;
      }
      return current.map((item) => (item.type === "product" && item.product.id === productId
        ? { ...item, quantity: roundQuantity(quantity), displayUnit, displayQuantity: displayQuantity != null ? roundQuantity(displayQuantity) : null }
        : item));
    });
  }

  function getCartInputUnit(item: CartProductItem): string {
    const baseUnit = getResolvedSaleUnit(item.product.unidad_de_venta);
    return cartInputUnit[item.product.id] ?? item.displayUnit ?? baseUnit;
  }

  function getCartDisplayValue(item: CartProductItem): number {
    const baseUnit = getResolvedSaleUnit(item.product.unidad_de_venta);
    const selectedUnit = getCartInputUnit(item);
    if (selectedUnit === baseUnit) {
      return item.quantity;
    }
    const match = getSubUnitsForBaseUnit(baseUnit).find((subUnit) => subUnit.unit === selectedUnit);
    if (!match) {
      return item.quantity;
    }
    if (item.displayUnit === selectedUnit && item.displayQuantity != null) {
      return item.displayQuantity;
    }
    return roundQuantity(item.quantity * match.factor);
  }

  function getCartStep(item: CartProductItem): number {
    const baseUnit = getResolvedSaleUnit(item.product.unidad_de_venta);
    const selectedUnit = getCartInputUnit(item);
    if (selectedUnit !== baseUnit) {
      // Asunción: sin una convención distinta del negocio, el paso de las sub-unidades es 1 (1 cm, 1 mm, 1 gramo, 1 ml).
      return 1;
    }
    return isIntegerUnit(baseUnit) ? 1 : 0.001;
  }

  function commitCartQuantity(item: CartProductItem, rawValue: number) {
    const baseUnit = getResolvedSaleUnit(item.product.unidad_de_venta);
    const selectedUnit = getCartInputUnit(item);
    if (selectedUnit === baseUnit) {
      updateQuantity(item.product.id, rawValue);
      return;
    }
    const match = getSubUnitsForBaseUnit(baseUnit).find((subUnit) => subUnit.unit === selectedUnit);
    if (!match) {
      updateQuantity(item.product.id, rawValue);
      return;
    }
    updateQuantity(item.product.id, rawValue / match.factor, selectedUnit, rawValue);
  }

  function handleCartUnitSelect(item: CartProductItem, newUnit: string) {
    const baseUnit = getResolvedSaleUnit(item.product.unidad_de_venta);
    setCartInputUnit((current) => ({ ...current, [item.product.id]: newUnit }));
    clearCartQuantityDraft(item.product.id);
    if (newUnit === baseUnit) {
      setCart((current) => current.map((cartItem) => (cartItem.type === "product" && cartItem.product.id === item.product.id
        ? { ...cartItem, displayUnit: null, displayQuantity: null }
        : cartItem)));
    }
  }

  function formatCartItemQuantity(item: CartProductItem) {
    if (item.displayUnit && item.displayQuantity != null) {
      return `${item.displayQuantity} ${item.displayUnit}`;
    }
    return formatSaleQuantity(item.quantity, item.product.unidad_de_venta);
  }

  async function handleScannerSubmit(rawInput = search) {
    if (!token) return;

    const normalizedCode = normalizeScannerCode(rawInput);
    if (!normalizedCode) {
      setScannerFeedback("");
      setScannerSelectionId(null);
      return;
    }
    if (!/^\d+$/.test(normalizedCode)) {
      return;
    }

    try {
      setError("");
      const params = new URLSearchParams({ activeOnly: "true", search: normalizedCode });
      if (catalogScope) {
        params.set("catalog_scope", catalogScope);
      }
      const response = await apiRequest<Product[]>(`/products?${params.toString()}`, { token });
      const exactProduct = response.find((product) => normalizeScannerCode(product.barcode || "") === normalizedCode);

      if (!exactProduct) {
        setScannerSelectionId(null);
        setScannerFeedback(`No se encontro un producto para el codigo ${normalizedCode}`);
        return;
      }

      addToCart(exactProduct);
      setSearch("");
      await loadProducts("");
      setScannerFeedback(`Producto agregado: ${exactProduct.name}`);
      setTimeout(() => setScannerFeedback(""), 2500);
    } catch (scannerError) {
      setScannerSelectionId(null);
      setScannerFeedback("");
      setError(scannerError instanceof Error ? scannerError.message : "No fue posible procesar el escaneo");
    }
  }

  async function handleQuickProductSubmit() {
    if (!token) return;

    const price = Number(quickProductForm.price);
    const costPrice = Number(quickProductForm.cost_price);
    const stock = Number(quickProductForm.stock);
    const porcentajeGanancia = quickProductForm.porcentaje_ganancia === "" ? null : Number(quickProductForm.porcentaje_ganancia);
    const resolvedSaleUnit = getResolvedSaleUnit(quickProductForm.unidad_de_venta);
    const sanitizedBarcode = quickProductForm.barcode.replace(/\D/g, "");

    if (!quickProductForm.name.trim()) {
      setQuickProductError("El nombre es obligatorio");
      return;
    }
    if (!quickProductForm.category.trim()) {
      setQuickProductError("La categoria es obligatoria");
      return;
    }
    if (requiresQuickCreateReason && !quickProductForm.reason.trim()) {
      setQuickProductError("El motivo es obligatorio");
      return;
    }
    if (Number.isNaN(price) || price <= 0) {
      setQuickProductError("El precio de venta debe ser mayor a cero");
      return;
    }
    if (Number.isNaN(costPrice) || costPrice < 0) {
      setQuickProductError("El costo debe ser cero o mayor");
      return;
    }
    if (hasMoreThanFiveDecimals(price) || hasMoreThanFiveDecimals(costPrice)) {
      setQuickProductError("Precio y costo solo aceptan hasta 5 decimales");
      return;
    }
    if (Number.isNaN(stock) || stock < 0) {
      setQuickProductError("El stock inicial debe ser cero o mayor");
      return;
    }
    if (porcentajeGanancia !== null && !Number.isFinite(porcentajeGanancia)) {
      setQuickProductError("El porcentaje de ganancia debe ser numerico");
      return;
    }
    try {
      validateQuantityByUnit(stock, resolvedSaleUnit, "El stock inicial");
    } catch (validationError) {
      setQuickProductError(validationError instanceof Error ? validationError.message : "No fue posible validar el stock");
      return;
    }

    try {
      setQuickProductSaving(true);
      setQuickProductError("");
      const createdProduct = await apiRequest<Product>("/products", {
        method: "POST",
        token,
        body: JSON.stringify({
          name: quickProductForm.name.trim(),
          sku: "",
          price,
          cost_price: costPrice,
          porcentaje_ganancia: porcentajeGanancia,
          unidad_de_venta: quickProductForm.unidad_de_venta || null,
          stock,
          stock_minimo: 0,
          stock_maximo: stock,
          category: quickProductForm.category.trim(),
          ieps: AUTO_IEPS_CATEGORIES.has(quickProductForm.category.trim().toLowerCase()) ? 8 : undefined,
          catalog_type: catalogType,
          barcode: sanitizedBarcode || undefined,
          supplier_name: quickProductForm.supplier_name.trim() || undefined,
          supplier_email: quickProductForm.supplier_email.trim() || undefined,
          supplier_phone: quickProductForm.supplier_phone.trim() || undefined,
          supplier_whatsapp: quickProductForm.supplier_whatsapp.trim() || undefined,
          supplier_observations: quickProductForm.supplier_observations.trim() || undefined,
          reason: quickProductForm.reason.trim() || undefined,
          source: "quick_sale_add",
          status: "activo",
          is_active: true,
          lot_number: showLotExpiryInQuickAdd ? (quickProductForm.lot_number.trim() || undefined) : undefined,
          expires_at: showLotExpiryInQuickAdd ? (quickProductForm.expires_at || undefined) : undefined
        })
      });

      addToCart(createdProduct);
      closeQuickAddModal();
      setSearch(createdProduct.name);
      setProducts((current) => [createdProduct, ...current.filter((product) => product.id !== createdProduct.id)]);
    } catch (quickAddError) {
      setQuickProductError(quickAddError instanceof Error ? quickAddError.message : "No fue posible dar de alta el producto");
    } finally {
      setQuickProductSaving(false);
    }
  }

  // true solo si la venta quedo guardada: el modal se queda abierto en cualquier otro caso.
  async function confirmSale(): Promise<boolean> {
    if (!token || cart.length === 0) return false;
    setSaleConflict(null);
    const matchedDebtorSuggestion = paymentMethod === "credit" ? findMatchingDebtorSuggestion(customerNameInput) : null;
    const resolvedCustomerName = paymentMethod === "credit"
      ? (matchedDebtorSuggestion?.customer_name || customerNameInput.trim())
      : customerName;
    if (paymentMethod === "cash" && cashReceived.trim() === "") {
      setCheckoutError("Debes capturar el dinero recibido");
      return false;
    }
    if (paymentMethod === "cash" && cashReceivedAmount <= 0) {
      setCheckoutError("El dinero recibido debe ser mayor a cero");
      return false;
    }
    if (paymentMethod === "cash" && cashReceivedAmount < total) {
      setCheckoutError("El dinero recibido no cubre el total");
      return false;
    }
    if (saleType === "invoice" && !canUseInvoice) {
      setCheckoutError("Faltan datos fiscales en el perfil del negocio");
      return false;
    }
    if (paymentMethod === "credit" && !resolvedCustomerName) {
      setCheckoutError("Debes capturar el nombre del comprador");
      return false;
    }

    let saved = false;
    try {
      setError("");
      setCheckoutError("");
      // La llave se conserva entre reintentos: el servidor devuelve la misma venta en vez de crear otra.
      saleKeyRef.current ||= createSaleKey();
      const response = await apiRequest<{ sale: Sale; warnings: string[]; receipt: SaleReceipt; replayed?: boolean }>("/sales", {
        method: "POST",
        token,
        body: JSON.stringify({
          idempotency_key: saleKeyRef.current,
          prescription_id: prescriptionSeedId || undefined,
          payment_method: paymentMethod,
          cash_received: paymentMethod === "cash" ? cashReceivedAmount : undefined,
          sale_type: saleType,
          customer: paymentMethod === "credit" ? {
            name: resolvedCustomerName,
            phone: customerPhone
          } : undefined,
          requires_administrative_invoice: requiresAdministrativeInvoice,
          initial_payment: paymentMethod === "credit" ? Number(initialPayment || 0) : 0,
          invoice_data: (saleType === "invoice" || requiresAdministrativeInvoice) ? {
            company: {
              rfc: invoiceData.company_rfc,
              razon_social: invoiceData.company_name,
              regimen_fiscal: invoiceData.company_tax_regime,
              direccion: invoiceData.company_address
            },
            client: {
              rfc: invoiceData.client_rfc,
              nombre: invoiceData.client_name,
              correo: invoiceData.client_email,
              telefono: invoiceData.client_phone,
              uso_cfdi: invoiceData.cfdi_use,
              regimen_fiscal: invoiceData.client_tax_regime
            },
            detail: {
              subtotal: total,
              iva: invoiceTax,
              total,
              payment_method: paymentMethod
            }
          } : undefined,
          cart_discount_type: cartDiscountType || undefined,
          cart_discount_value: cartDiscountType ? Number(cartDiscountValue || 0) : undefined,
          items: cart.map((item) =>
            item.type === "kit"
              ? { kit_id: item.kit.id, quantity: item.quantity }
              : {
                  product_id: item.product.id,
                  quantity: item.quantity,
                  unit_price: item.product.effective_price ?? item.product.price,
                  prescription_item_id: item.prescriptionItemId ?? undefined,
                  display_unit: item.displayUnit ?? undefined,
                  display_quantity: item.displayQuantity ?? undefined
                }
          )
        })
      });

      saved = true;
      saleKeyRef.current = "";
      if (response.replayed) setRegisteredSale(response.sale);
      setWarnings(response.warnings);
      setLastReceipt(response.receipt);
      setLastSaleItems(cart);
      setLastSale(response.sale);

      // La venta ya se cobro en este punto — si esto falla, NO se revierte
      // ni se muestra como error bloqueante, solo se agrega a warnings para
      // que caja sepa que debe marcar la solicitud como completada a mano.
      if (checkoutRequestId && response.sale?.id) {
        try {
          await apiRequest(`/prescription-checkout-requests/${checkoutRequestId}/complete`, {
            method: "POST",
            token,
            body: JSON.stringify({ sale_id: response.sale.id })
          });
        } catch (completeError) {
          const msg = completeError instanceof Error ? completeError.message : "Error desconocido";
          setWarnings((prev) => [...prev, `La venta se registro correctamente, pero no fue posible marcar la solicitud de cobro como completada: ${msg}`]);
        }
      }

      // Timbrar CFDI si addon activo y la venta requiere factura
      if (cfdiAddonActive && saleType === "invoice" && response.sale?.id) {
        try {
          await apiRequest("/cfdi/invoices", {
            method: "POST",
            token,
            body: JSON.stringify({
              sale_id: response.sale.id,
              client_rfc: invoiceData.client_rfc || "XAXX010101000",
              client_name: invoiceData.client_name || "Público en General",
              client_email: invoiceData.client_email || undefined,
              client_tax_regime: invoiceData.client_tax_regime || undefined,
              cfdi_use: invoiceData.cfdi_use || "G03",
              payment_form: paymentMethod === "cash" ? "01" : paymentMethod === "card" ? "04" : "03",
              total,
              items: cart
                .filter((item): item is CartProductItem => item.type === "product")
                .map((item) => ({
                  description: item.product.name,
                  product_key: "01010101",
                  unit_key: "H87",
                  unit_price: item.product.effective_price ?? item.product.price,
                  quantity: item.quantity
                }))
            })
          });
        } catch (stampErr) {
          const msg = stampErr instanceof Error ? stampErr.message : "Error desconocido al timbrar";
          setCfdiStampError(msg);
        }
      }

      resetSaleForm();
      setPrescriptionSeedId(null);
      setCheckoutRequestId(null);
      setSearchParams((current) => {
        current.delete("prescription_id");
        current.delete("checkout_request_id");
        return current;
      }, { replace: true });
      await loadProducts(search);
      await loadRecentSales();
      await loadProfile();
      loadRecentUserProducts().catch(() => undefined);
      if (!response.replayed) window.setTimeout(() => searchInputRef.current?.focus(), 0);
    } catch (saleError) {
      if (saved) {
        setError(saleError instanceof Error ? saleError.message : "No fue posible confirmar la venta");
      } else {
        const conflict = getSaleConflict(saleError);
        setSaleConflict(conflict);
        if (!conflict) setCheckoutError(getSaleErrorMessage(saleError, "No fue posible confirmar la venta"));
      }
    }
    return saved;
  }

  async function submitCheckout() {
    setConfirmSaleLoading(true);
    try {
      if (await confirmSale()) setShowCheckoutModal(false);
    } finally {
      setConfirmSaleLoading(false);
    }
  }

  async function retryCfdiStamp() {
    if (!token || !lastSale?.id) return;
    try {
      setCfdiStampError(null);
      await apiRequest("/cfdi/invoices", {
        method: "POST",
        token,
        body: JSON.stringify({
          sale_id: lastSale.id,
          client_rfc: invoiceData.client_rfc || "XAXX010101000",
          client_name: invoiceData.client_name || "Público en General",
          client_email: invoiceData.client_email || undefined,
          client_tax_regime: invoiceData.client_tax_regime || undefined,
          cfdi_use: invoiceData.cfdi_use || "G03",
          payment_form: lastSale.payment_method === "cash" ? "01" : lastSale.payment_method === "card" ? "04" : "03",
          total: lastSale.total,
          items: lastSaleItems
            .filter((item): item is CartProductItem => item.type === "product")
            .map((item) => ({
              description: item.product.name,
              product_key: "01010101",
              unit_key: "H87",
              unit_price: item.product.effective_price ?? item.product.price,
              quantity: item.quantity
            }))
        })
      });
      setWarnings((prev) => [...prev, "Timbrado CFDI completado exitosamente."]);
    } catch (retryErr) {
      const msg = retryErr instanceof Error ? retryErr.message : "Error desconocido al reintentar timbrado";
      setCfdiStampError(msg);
    }
  }

  async function printLastTicket() {
    if (!lastSale) {
      return;
    }

    const itemsHtml = lastSaleItems.map((item) => {
      if (item.type === "kit") {
        return `<tr><td>${escapeHtml(item.kit.name)} (Kit)</td><td>${escapeHtml(String(item.quantity))} pieza</td><td>${escapeHtml(currency(getKitEffectivePrice(item.kit)))}</td></tr>`;
      }
      return `<tr><td>${escapeHtml(item.product.name)}</td><td>${escapeHtml(formatCartItemQuantity(item))}</td><td>${escapeHtml(currency(item.product.effective_price ?? item.product.price))}</td></tr>`;
    }).join("");

    const bodyHtml = `
      <style>
        @page { size: 58mm auto; margin: 0; }
        body { font-family: Arial, sans-serif; padding: 4px; }
        h1 { font-size: 13px; margin: 0 0 6px; }
        p { font-size: 10px; margin: 2px 0; }
        table { width: 100%; border-collapse: collapse; margin-top: 6px; }
        td, th { font-size: 9px; text-align: left; padding: 2px 0; border-bottom: 1px solid #ddd; }
        @media print {
          body { width: ${THERMAL_PRINTABLE_WIDTH_MM}mm; margin: 0 0 0 ${THERMAL_PRINTABLE_LEFT_OFFSET_MM}mm; padding: 4px; }
        }
      </style>
      <h1>${escapeHtml(profile?.company_name || profile?.fiscal_business_name || "POS APP")}</h1>
      <p>Folio: ${escapeHtml(lastSale.id)}</p>
      <p>Fecha: ${escapeHtml(shortDateTime(lastSale.created_at))}</p>
      <p>Cajero: ${escapeHtml(lastSale.cashier_name || user?.full_name || "-")}</p>
      <p>Pago: ${escapeHtml(getPaymentMethodLabel(lastSale.payment_method))}</p>
      <table>
        <thead><tr><th>Producto</th><th>Cantidad</th><th>Precio</th></tr></thead>
        <tbody>${itemsHtml}</tbody>
      </table>
      <p><strong>Total: ${escapeHtml(currency(lastSale.total))}</strong></p>
    `;

    const printInBrowser = () => {
      printHtmlDocument({
        title: `Ticket ${lastSale.id}`,
        bodyHtml,
        features: "width=420,height=720",
        onBlocked: () => setError("El navegador bloqueó la ventana de impresión. Permite popups e intenta nuevamente.")
      });
    };

    const printerName = profile?.printer_name;
    if (printerName && token) {
      try {
        if (!isQzConnected()) {
          await connectQz(token);
        }
        await printTicketViaQz(printerName, bodyHtml);
        return;
      } catch (qzError) {
        setInfo("No fue posible imprimir en silencio, abriendo el diálogo de impresión normal");
        printInBrowser();
        return;
      }
    }

    printInBrowser();
  }

  return (
    <section className="page-grid sales-layout">
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>{salesTitle}</h2>
          </div>
          <div className="inline-actions">
            {canQuickCreateProduct ? (
              <button className="button" onClick={openQuickAddModal} type="button">Alta Rápida</button>
            ) : null}
            <input
              ref={searchInputRef}
              className="search-input"
              placeholder="Buscar por nombre, proveedor o código de barras"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  handleScannerSubmit(search).catch(() => {});
                }
              }}
            />
          </div>
        </div>
        {error ? <p className="error-text">{error}</p> : null}
        {checkoutError && !showCheckoutModal ? <p className="error-text">{checkoutError}</p> : null}
        {scannerFeedback ? <p className="muted">{scannerFeedback}</p> : null}
        <div className="sales-catalog-tabs">
          <button
            className={`sales-tab${activeTab === "products" ? " sales-tab--active" : ""}`}
            onClick={() => setActiveTab("products")}
            type="button"
          >
            Productos
          </button>
          <button
            className={`sales-tab${activeTab === "kits" ? " sales-tab--active" : ""}`}
            onClick={() => setActiveTab("kits")}
            type="button"
          >
            Kits
          </button>
        </div>
        {activeTab === "products" ? (
          <div className="product-grid">
            {displayProducts.map((product) => (
              <button
                key={product.id}
                className={`catalog-card ${scannerSelectionId === product.id ? "table-row-active" : ""}`}
                disabled={(controlsStock(user?.pos_type) && Number(product.stock) <= 0) || product.status === "inactivo" || !product.is_active}
                onClick={() => addToCart(product)}
                type="button"
              >
                <div className="catalog-card-header">
                  {product.image_path ? (
                    <img alt={product.name} className="catalog-thumb" src={resolveProductImageUrl(product.image_path) || ""} />
                  ) : (
                    <div className="catalog-thumb catalog-thumb-placeholder" aria-hidden="true">IMG</div>
                  )}
                  <strong>{product.name}</strong>
                </div>
                {user?.pos_type === "Papeleria" && product.description ? (
                  <small className="muted">{product.description}</small>
                ) : null}
                {product.is_on_sale ? (
                  <div className="price-stack">
                    <span className="price-original">{currency(product.price)}</span>
                    <strong>{currency(product.effective_price ?? product.price)}</strong>
                  </div>
                ) : (
                  <span>{currency(product.effective_price ?? product.price)}</span>
                )}
                <small>Stock: {formatSaleQuantity(Number(product.stock), product.unidad_de_venta)}</small>
              </button>
            ))}
            {displayProducts.length === 0 && !scannerFeedback ? (
              <div className="empty-state-card">
                <p className="muted">
                  {search.trim() ? "No se encontraron coincidencias para esta busqueda." : "No hay productos activos para mostrar."}
                </p>
              </div>
            ) : null}
          </div>
        ) : (
          <>
            <input
              className="search-input sales-kit-search"
              placeholder="Buscar kits por nombre o SKU"
              value={kitSearch}
              onChange={(event) => setKitSearch(event.target.value)}
            />
            <div className="product-grid" style={{ marginTop: "0.75rem" }}>
              {kits.map((kit) => (
                <button
                  key={kit.id}
                  className="catalog-card"
                  onClick={() => { addKitToCart(kit).catch(() => setError("No fue posible agregar el kit al carrito")); }}
                  type="button"
                >
                  <div className="catalog-card-header">
                    <strong>{kit.name}</strong>
                    <span className="sales-kit-badge">KIT</span>
                  </div>
                  <span>
                    {kit.effective_price != null
                      ? currency(Number(kit.effective_price))
                      : kit.price_mode === "fixed" && kit.fixed_price != null
                        ? currency(Number(kit.fixed_price))
                        : "—"}
                  </span>
                  {kit.item_count != null ? <small>{kit.item_count} componente{kit.item_count !== 1 ? "s" : ""}</small> : null}
                </button>
              ))}
              {kits.length === 0 ? (
                <div className="empty-state-card">
                  <p className="muted">{kitSearch.trim() ? "No se encontraron kits para esta búsqueda." : "No hay kits activos."}</p>
                </div>
              ) : null}
            </div>
          </>
        )}
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2>Carrito</h2>
          <button className="button ghost" onClick={resetSaleForm} type="button">Limpiar</button>
        </div>
        {canApplyDiscount(user?.role) ? (
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", marginBottom: "0.5rem" }}>
            <select
              data-hotkey="cart-discount"
              value={cartDiscountType}
              onChange={(e) => {
                const nextType = e.target.value as typeof cartDiscountType;
                setCartDiscountType(nextType);
                if (nextType === "percentage" && Number(cartDiscountValue) > 100) {
                  setCartDiscountValue("100");
                } else {
                  setCartDiscountValue("");
                }
              }}
              style={{ minWidth: 130 }}
            >
              <option value="">Sin descuento</option>
              <option value="percentage">% Porcentaje</option>
              <option value="fixed">$ Monto fijo</option>
            </select>
            {cartDiscountType ? (
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={cartDiscountType === "percentage" ? 100 : undefined}
                step="0.01"
                placeholder={cartDiscountType === "percentage" ? "0–100" : "0.00"}
                value={cartDiscountValue}
                onChange={(e) => {
                  const raw = e.target.value;
                  const numericValue = Number(raw);
                  if (raw !== "" && Number.isFinite(numericValue)) {
                    if (numericValue < 0) {
                      setCartDiscountValue("0");
                      return;
                    }
                    if (cartDiscountType === "percentage" && numericValue > 100) {
                      setCartDiscountValue("100");
                      return;
                    }
                  }
                  setCartDiscountValue(raw);
                }}
                style={{ width: 90 }}
              />
            ) : null}
          </div>
        ) : null}
        {cartDiscountAmount > 0 ? (
          <div className="total-box secondary" style={{ marginBottom: "0.5rem" }}>
            <span>Descuento</span>
            <strong style={{ color: "var(--ankode-green)" }}>-{currency(cartDiscountAmount)}</strong>
          </div>
        ) : null}
        <div className="sales-actions">
          <div className="total-box">
            <span>Total</span>
            <strong>{currency(total)}</strong>
          </div>
          <button
            className="button"
            disabled={cart.length === 0}
            onClick={() => setShowCheckoutModal(true)}
            type="button"
          >
            Finalizar venta
          </button>
          <label>
            Metodo de pago
            <select value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value as typeof paymentMethod)}>
              <option value="cash">{getPaymentMethodLabel("cash")}</option>
              <option value="card">{getPaymentMethodLabel("card")}</option>
              {canUseCredit ? <option value="credit">{getPaymentMethodLabel("credit")}</option> : null}
              <option value="transfer">{getPaymentMethodLabel("transfer")}</option>
            </select>
          </label>
          <label>
            Tipo de salida
            <select value={saleType} onChange={(event) => setSaleType(event.target.value as typeof saleType)}>
              <option value="ticket">{getSaleTypeLabel("ticket")}</option>
              {canUseInvoice ? (
                <option value="invoice">{getSaleTypeLabel("invoice")}</option>
              ) : null}
            </select>
          </label>
          {!cfdiAddonActive && (
            <label className="checkbox-row">
              <input checked={requiresAdministrativeInvoice} onChange={(event) => setRequiresAdministrativeInvoice(event.target.checked)} type="checkbox" />
              <span>Requiere factura</span>
            </label>
          )}
        </div>
        <div className="table-wrap" style={{ overflowY: "auto", maxHeight: "340px" }}>
          <table>
            <thead>
              <tr>
                <th>Producto</th>
                <th>Cantidad</th>
                <th>Precio</th>
                <th>Subtotal</th>
              </tr>
            </thead>
            <tbody>
              {cart.map((item) => {
                if (item.type === "kit") {
                  const kitPrice = getKitEffectivePrice(item.kit);
                  return (
                    <Fragment key={`kit-${item.kit.id}`}>
                      <tr>
                        <td>
                          <div className="cart-product-cell">
                            <span>{item.kit.name}</span>
                            <span className="sales-kit-badge">KIT</span>
                          </div>
                        </td>
                        <td>
                          <div className="quantity-control">
                            <button onClick={() => { updateKitQuantity(item.kit.id, item.quantity - 1); clearKitQuantityDraft(item.kit.id); }} type="button">-</button>
                            <input
                              min="0"
                              inputMode="numeric"
                              step="1"
                              type="number"
                              value={getKitQuantityDraft(item.kit.id, item.quantity)}
                              onChange={(event) => setKitQuantityDraft(item.kit.id, event.target.value)}
                              onBlur={(event) => { updateKitQuantity(item.kit.id, Number(event.target.value)); clearKitQuantityDraft(item.kit.id); }}
                            />
                            <span>pieza</span>
                            <button onClick={() => { updateKitQuantity(item.kit.id, item.quantity + 1); clearKitQuantityDraft(item.kit.id); }} type="button">+</button>
                          </div>
                        </td>
                        <td>{currency(kitPrice)}</td>
                        <td>{currency(kitPrice * item.quantity)}</td>
                      </tr>
                      {item.kit.items?.length ? (
                        <tr>
                          <td colSpan={4} style={{ paddingTop: 0 }}>
                            <ul className="sales-kit-components">
                              {item.kit.items.map((comp) => (
                                <li key={comp.product_id}>{comp.product_name} × {comp.quantity * item.quantity}</li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                }
                const baseUnit = getResolvedSaleUnit(item.product.unidad_de_venta);
                const subUnits = getSubUnitsForBaseUnit(baseUnit);
                return (
                  <tr key={item.product.id}>
                    <td>
                      <div className="cart-product-cell">
                        <span>{item.product.name}</span>
                        {item.product.is_on_sale ? <span className="offer-badge">Oferta | Remate</span> : null}
                      </div>
                    </td>
                    <td>
                      <div className="quantity-control">
                        <button onClick={() => { commitCartQuantity(item, roundQuantity(getCartDisplayValue(item) - getCartStep(item))); clearCartQuantityDraft(item.product.id); }} type="button">-</button>
                        <input
                          min="0"
                          inputMode="decimal"
                          step={String(getCartStep(item))}
                          type="number"
                          value={getCartQuantityDraft(item.product.id, getCartDisplayValue(item))}
                          onChange={(event) => setCartQuantityDraft(item.product.id, event.target.value)}
                          onBlur={(event) => { commitCartQuantity(item, Number(event.target.value)); clearCartQuantityDraft(item.product.id); }}
                        />
                        {subUnits.length ? (
                          <select value={getCartInputUnit(item)} onChange={(event) => handleCartUnitSelect(item, event.target.value)}>
                            <option value={baseUnit}>{baseUnit}</option>
                            {subUnits.map((subUnit) => (
                              <option key={subUnit.unit} value={subUnit.unit}>{subUnit.unit}</option>
                            ))}
                          </select>
                        ) : (
                          <span>{baseUnit}</span>
                        )}
                        <button onClick={() => { commitCartQuantity(item, roundQuantity(getCartDisplayValue(item) + getCartStep(item))); clearCartQuantityDraft(item.product.id); }} type="button">+</button>
                      </div>
                    </td>
                    <td>
                      {item.product.is_on_sale ? (
                        <div className="price-stack">
                          <span className="price-original">{currency(item.product.price)}</span>
                          <strong>{currency(item.product.effective_price ?? item.product.price)}</strong>
                        </div>
                      ) : (
                        currency(item.product.effective_price ?? item.product.price)
                      )}
                    </td>
                    <td>{currency(Number(item.product.effective_price ?? item.product.price) * item.quantity)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {!canUseCredit ? (
          <div className="warning-box">
            <p>Credito y Cobranza no esta disponible para el giro Dentista.</p>
          </div>
        ) : null}

        {requiresAdministrativeInvoice ? (
          <div className="warning-box">
            <p>La venta creará una factura administrativa pendiente.</p>
          </div>
        ) : null}

        {warnings.length ? (
          <div className="warning-box">
            {warnings.map((warning) => <p key={warning}>{translateErrorMessage(warning)}</p>)}
          </div>
        ) : null}

        {lastSale ? (
          <div className="info-card">
            <div className="panel-header">
              <h3>Ticket / comprobante interno</h3>
              <button className="button ghost" onClick={printLastTicket} type="button">Imprimir ticket</button>
            </div>
            {info ? <p className="success-text">{info}</p> : null}
            <p>Venta #{lastSale.id} | {shortDateTime(lastSale.created_at)}</p>
            <p>Total: {currency(lastSale.total)}</p>
            <p>Metodo: {getPaymentMethodLabel(lastSale.payment_method)}</p>
            {lastSale.requires_administrative_invoice ? <p>Factura administrativa: pendiente</p> : null}
            {lastReceipt?.bank_details ? (
              <>
                <p>Banco: {lastReceipt.bank_details.bank || "-"}</p>
                <p>CLABE: {lastReceipt.bank_details.clabe || "-"}</p>
                <p>Beneficiario: {lastReceipt.bank_details.beneficiary || "-"}</p>
              </>
            ) : null}
            {lastSaleItems.length ? <p>Productos: {lastSaleItems.map((item) => item.type === "kit" ? `${item.quantity} ${item.kit.name}` : `${formatCartItemQuantity(item)} ${item.product.name}`).join(", ")}</p> : null}
            {lastSale.payment_method === "credit" ? <p>Saldo pendiente: {currency(lastReceipt?.balance_due || 0)}</p> : null}
            {lastSale.sale_type === "invoice" && lastReceipt?.invoice_status ? <p>Estado factura: {lastReceipt.invoice_status}</p> : null}
            {lastSale.sale_type === "invoice" && lastReceipt?.stamp_status ? <p>Estado timbre: {lastReceipt.stamp_status}</p> : null}
            {cfdiStampError ? (
              <div className="warning-box" style={{ marginTop: 8 }}>
                <p>El timbrado CFDI falló: {cfdiStampError}</p>
                <button className="button ghost" onClick={retryCfdiStamp} type="button">Reintentar timbrado</button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2>Ultimas 10 ventas</h2>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Ticket #</th>
                <th>Fecha</th>
                <th>Cajero</th>
                <th>Pago</th>
                <th>Productos</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {recentSales.map((sale) => (
                <Fragment key={sale.id}>
                  <tr
                    className={expandedSaleId === sale.id ? "table-row-active" : ""}
                    style={{ cursor: "pointer" }}
                    onClick={() => {
                      if (expandedSaleId === sale.id) {
                        setExpandedSaleId(null);
                        setExpandedSaleDetail(null);
                      } else {
                        setExpandedSaleId(sale.id);
                        fetchExpandedSaleDetail(sale.id);
                      }
                    }}
                  >
                    <td>#{sale.id}</td>
                    <td>{shortDate(sale.sale_date)}</td>
                    <td>{sale.cashier_name}</td>
                    <td>{getPaymentMethodLabel(sale.payment_method)}</td>
                    <td>{sale.items_summary || "—"}</td>
                    <td>{currency(sale.total)}</td>
                  </tr>
                  {expandedSaleId === sale.id ? (
                    <tr>
                      <td colSpan={6} style={{ padding: 0 }}>
                        {loadingExpandedDetail ? (
                          <p className="muted" style={{ padding: "1rem" }}>Cargando detalle...</p>
                        ) : expandedSaleDetail ? (
                          <div style={{ padding: "1rem" }} className="info-card">
                            <p><strong>Ticket #{expandedSaleDetail.id}</strong> · {shortDateTime(expandedSaleDetail.created_at)}</p>
                            <p>Cajero: {expandedSaleDetail.cashier_name || "—"}</p>
                            <p>Método: {getPaymentMethodLabel(expandedSaleDetail.payment_method)}</p>
                            <div className="table-wrap">
                              <table>
                                <thead>
                                  <tr>
                                    <th>Producto</th>
                                    <th>Cantidad</th>
                                    <th>Precio unit.</th>
                                    <th>Subtotal</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {expandedSaleDetail.items.map((item) => (
                                    <tr key={item.id}>
                                      <td>{item.product_name}</td>
                                      <td>{item.quantity} {item.unidad_de_venta || ""}</td>
                                      <td>{currency(item.unit_price)}</td>
                                      <td>{currency(item.subtotal)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                            <SaleReturnModal
                              saleDetail={expandedSaleDetail}
                              token={token ?? ""}
                              canAuthorizeReturn={canAuthorizeReturn}
                              onClose={() => {}}
                              onSuccess={() => {
                                loadRecentSales().catch(() => undefined);
                                fetchExpandedSaleDetail(expandedSaleDetail.id);
                              }}
                            />
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showQuickAddModal ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal-card quick-product-modal" onKeyDownCapture={focusNextInputOnEnter}>
            <div className="panel-header">
              <div>
                <h3>Alta Rapida</h3>
                <p className="muted">Registra el producto sin salir de ventas.</p>
              </div>
              <button className="button ghost" onClick={closeQuickAddModal} type="button">Cerrar</button>
            </div>
            {quickProductError ? <p className="error-text">{quickProductError}</p> : null}
            <div className="product-form-grid product-form-grid-wide">
              <label>
                Nombre *
                <input
                  value={quickProductForm.name}
                  onChange={(event) => setQuickProductForm({ ...quickProductForm, name: event.target.value })}
                />
              </label>
              {requiresQuickCreateReason ? (
                <label>
                  Motivo *
                  <input
                    value={quickProductForm.reason}
                    onChange={(event) => setQuickProductForm({ ...quickProductForm, reason: event.target.value })}
                  />
                </label>
              ) : null}
              <label>
                Costo del producto
                <input
                  min="0"
                  inputMode="decimal"
                  step="0.00001"
                  type="number"
                  value={quickProductForm.cost_price}
                  onChange={(event) => setQuickProductForm({ ...quickProductForm, cost_price: event.target.value, price: quickProductForm.porcentaje_ganancia === "" ? quickProductForm.price : recalculatePrice(event.target.value, quickProductForm.porcentaje_ganancia) })}
                />
              </label>
              <label>
                Precio al público *
                <input
                  min="0"
                  inputMode="decimal"
                  step="0.00001"
                  type="number"
                  value={quickProductForm.price}
                  onChange={(event) => setQuickProductForm({ ...quickProductForm, price: event.target.value, porcentaje_ganancia: recalculateGain(quickProductForm.cost_price, event.target.value) })}
                />
              </label>
              <label>
                % ganancia
                <input
                  inputMode="decimal"
                  step="0.001"
                  type="number"
                  value={quickProductForm.porcentaje_ganancia}
                  onChange={(event) => setQuickProductForm({ ...quickProductForm, porcentaje_ganancia: event.target.value, price: event.target.value === "" ? quickProductForm.price : recalculatePrice(quickProductForm.cost_price, event.target.value) })}
                />
              </label>
              <label>
                Stock inicial
                <input
                  min="0"
                  inputMode="decimal"
                  step={isIntegerUnit(getResolvedSaleUnit(quickProductForm.unidad_de_venta)) ? "1" : "0.001"}
                  type="number"
                  value={quickProductForm.stock}
                  onChange={(event) => setQuickProductForm({ ...quickProductForm, stock: event.target.value })}
                />
              </label>
              <label>
                Categoria *
                <input
                  list="quick-category-options"
                  value={quickProductForm.category}
                  onChange={(event) => {
                    setQuickProductForm({ ...quickProductForm, category: event.target.value });
                    loadCategories(event.target.value).catch(() => setCategories([]));
                  }}
                />
              </label>
              <label>
                Unidad de venta
                <select value={quickProductForm.unidad_de_venta} onChange={(event) => setQuickProductForm({ ...quickProductForm, unidad_de_venta: event.target.value as SaleUnit | "" })}>
                  <option value="">Pieza</option>
                  {SALE_UNITS.filter((u) => u !== "pieza").map((unit) => (
                    <option key={unit} value={unit}>{unit.charAt(0).toUpperCase() + unit.slice(1)}</option>
                  ))}
                </select>
              </label>
              <label>
                Nombre del proveedor
                <input
                  list="quick-supplier-options"
                  value={quickProductForm.supplier_name}
                  onChange={(event) => handleQuickSupplierNameChange(event.target.value)}
                  placeholder="Selecciona o escribe un proveedor"
                />
              </label>
              <label>
                Codigo de barras
                <input
                  placeholder="Opcional, se genera si lo dejas vacio"
                  value={quickProductForm.barcode}
                  onChange={(event) => setQuickProductForm({ ...quickProductForm, barcode: event.target.value.replace(/\D/g, ""), barcode_manually_edited: true })}
                />
              </label>
              {showLotExpiryInQuickAdd ? (
                <>
                  <label>
                    Número de lote
                    <input
                      placeholder="Opcional"
                      value={quickProductForm.lot_number}
                      onChange={(event) => setQuickProductForm({ ...quickProductForm, lot_number: event.target.value })}
                    />
                  </label>
                  <label>
                    Fecha de vencimiento
                    <input
                      type="date"
                      value={quickProductForm.expires_at}
                      onChange={(event) => setQuickProductForm({ ...quickProductForm, expires_at: event.target.value })}
                    />
                  </label>
                </>
              ) : null}
              <label>
                WhatsApp proveedor
                <input
                  value={quickProductForm.supplier_whatsapp}
                  onChange={(event) => {
                    setQuickSupplierTouched((current) => ({ ...current, supplier_whatsapp: true }));
                    setQuickProductForm({ ...quickProductForm, supplier_whatsapp: event.target.value });
                  }}
                />
              </label>
              <label>
                Teléfono proveedor
                <input
                  value={quickProductForm.supplier_phone}
                  onChange={(event) => {
                    setQuickSupplierTouched((current) => ({ ...current, supplier_phone: true }));
                    setQuickProductForm({ ...quickProductForm, supplier_phone: event.target.value });
                  }}
                />
              </label>
              <label>
                Correo proveedor
                <input
                  type="email"
                  value={quickProductForm.supplier_email}
                  onChange={(event) => {
                    setQuickSupplierTouched((current) => ({ ...current, supplier_email: true }));
                    setQuickProductForm({ ...quickProductForm, supplier_email: event.target.value });
                  }}
                />
              </label>
              <label className="form-span-2">
                Observaciones proveedor
                <textarea
                  value={quickProductForm.supplier_observations}
                  onChange={(event) => {
                    setQuickSupplierTouched((current) => ({ ...current, supplier_observations: true }));
                    setQuickProductForm({ ...quickProductForm, supplier_observations: event.target.value });
                  }}
                />
              </label>
            </div>
            <datalist id="quick-supplier-options">
              {quickSupplierOptions.map((supplier) => (
                <option key={supplier.id} value={supplier.name} />
              ))}
            </datalist>
            <datalist id="quick-category-options">
              {categories.map((category) => (
                <option key={category} value={category} />
              ))}
            </datalist>
            <div className="inline-actions modal-actions-end">
              <button className="button ghost" onClick={closeQuickAddModal} type="button">Cancelar</button>
              <button className="button" disabled={quickProductSaving} onClick={handleQuickProductSubmit} type="button">
                {quickProductSaving ? "Guardando..." : "Guardar y agregar"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {registeredSale ? (
        <RegisteredSaleNotice
          onClose={() => {
            setRegisteredSale(null);
            window.setTimeout(() => searchInputRef.current?.focus(), 0);
          }}
          sale={registeredSale}
        />
      ) : null}

      {showCheckoutModal && cart.length > 0 ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal-card" style={{ maxWidth: "520px", width: "95vw" }}>
            <div className="panel-header">
              <div>
                <h3>Finalizar venta</h3>
                <p className="muted">Revisa los datos antes de confirmar.</p>
              </div>
              <button className="button ghost" onClick={() => setShowCheckoutModal(false)} type="button">Cerrar</button>
            </div>

            <div className="total-box">
              <span>Total a cobrar</span>
              <strong>{currency(total)}</strong>
            </div>

            {paymentMethod === "cash" ? (
              <div className="form-section-grid">
                <label>
                  Dinero recibido *
                  <input
                    autoFocus
                    min="0"
                    inputMode="decimal"
                    step="0.01"
                    type="number"
                    value={cashReceived}
                    onChange={(event) => setCashReceived(event.target.value)}
                    onKeyDown={async (event) => {
                      if (event.key !== "Enter") return;
                      if (confirmSaleLoading || !hasValidCashReceived) return;
                      await submitCheckout();
                    }}
                  />
                </label>
                {!hasValidCashReceived ? <p className="error-text">Captura un monto igual o mayor al total para finalizar la venta.</p> : null}
                <div className="total-box secondary">
                  <span>Cambio</span>
                  <strong>{currency(cashChange)}</strong>
                </div>
              </div>
            ) : null}

            {paymentMethod === "credit" ? (
              <div className="form-section-grid">
                <label>
                  Nombre del comprador *
                  <input
                    list="debtor-suggestions"
                    value={customerNameInput}
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      const matchedSuggestion = findMatchingDebtorSuggestion(nextValue);
                      if (matchedSuggestion) {
                        const normalizedSelectedName = String(matchedSuggestion.customer_name || "").trim();
                        const normalizedSelectedPhone = String(matchedSuggestion.customer_phone || "").trim();
                        setCustomerNameInput(normalizedSelectedName);
                        setCustomerName(normalizedSelectedName);
                        setCustomerPhone(normalizedSelectedPhone);
                        if (matchedSuggestion.catalog_id) {
                          loadClientBalance(matchedSuggestion.catalog_id);
                        } else {
                          setClientBalance(null);
                        }
                        return;
                      }
                      setClientBalance(null);
                      setCustomerPhone("");
                      setCustomerNameInput(nextValue);
                      setCustomerName(nextValue.trim());
                    }}
                    onBlur={() => {
                      const matchedSuggestion = findMatchingDebtorSuggestion(customerNameInput);
                      if (matchedSuggestion) {
                        const normalizedSelectedName = String(matchedSuggestion.customer_name || "").trim();
                        const normalizedSelectedPhone = String(matchedSuggestion.customer_phone || "").trim();
                        setCustomerNameInput(normalizedSelectedName);
                        setCustomerName(normalizedSelectedName);
                        setCustomerPhone(normalizedSelectedPhone);
                        if (matchedSuggestion.catalog_id) {
                          loadClientBalance(matchedSuggestion.catalog_id);
                        } else {
                          setClientBalance(null);
                        }
                        return;
                      }
                      setClientBalance(null);
                      setCustomerPhone("");
                      setCustomerName(customerNameInput.trim());
                    }}
                  />
                </label>
                <label>
                  Teléfono
                  <input value={customerPhone} onChange={(event) => setCustomerPhone(event.target.value)} />
                </label>
                {clientBalance !== null && clientBalance.deuda_total > 0 ? (
                  <div style={{ fontSize: "0.85rem" }}>
                    {clientBalance.credit_limit !== null && clientBalance.deuda_total / clientBalance.credit_limit > 0.8 ? (
                      <span style={{ color: "var(--color-text-danger)", fontWeight: 600 }}>
                        Límite: {currency(clientBalance.deuda_total)} / {currency(clientBalance.credit_limit)}
                      </span>
                    ) : (
                      <span style={{ color: "var(--color-text-warning)", fontWeight: 600 }}>
                        Debe: {currency(clientBalance.deuda_total)}
                      </span>
                    )}
                  </div>
                ) : null}
                <label>
                  Pago inicial
                  <input min="0" inputMode="decimal" step="0.01" type="number" value={initialPayment} onChange={(event) => setInitialPayment(event.target.value)} />
                </label>
                <div className="total-box secondary">
                  <span>Saldo pendiente</span>
                  <strong>{currency(pendingBalance)}</strong>
                  {clientBalance !== null && clientBalance.deuda_total > 0 ? (
                    <span style={{ fontSize: "0.78rem", color: "var(--color-text-warning)",
                      fontWeight: 500, marginTop: "2px", display: "block" }}>
                      Deuda actual del cliente: {currency(clientBalance.deuda_total)}
                    </span>
                  ) : null}
                </div>
                <datalist id="debtor-suggestions">
                  {debtorSuggestions.map((suggestion) => (
                    <option key={suggestion.match_key || `${suggestion.customer_name}-${suggestion.customer_phone || "sin-telefono"}`} value={getDebtorSelectionLabel(suggestion)}>
                      {suggestion.customer_phone || "Sin teléfono"} · {suggestion.sale_count} venta(s)
                    </option>
                  ))}
                </datalist>
              </div>
            ) : null}

            {saleType === "invoice" || requiresAdministrativeInvoice ? (
              <div className="invoice-grid">
                <div className="info-card">
                  <h3>Datos cliente</h3>
                  <label>
                    Cliente
                    {invoiceClientMode === "select" ? (
                      <>
                        <select
                          value=""
                          onChange={(event) => {
                            const clientId = Number(event.target.value);
                            if (clientId === 0) {
                              setInvoiceData({ ...invoiceData, client_name: "Público en General", client_rfc: "XAXX010101000", client_email: "", client_phone: "", client_tax_regime: "616" });
                            } else {
                              const client = invoiceClients.find((c) => c.id === clientId);
                              if (client) {
                                setInvoiceData({ ...invoiceData, client_name: client.name, client_rfc: client.tax_id || "", client_email: client.email || "", client_phone: client.phone || "" });
                              }
                            }
                          }}
                        >
                          <option value="">— Seleccionar cliente —</option>
                          <option value="0">Público en General</option>
                          {invoiceClients.map((client) => (
                            <option key={client.id} value={client.id}>{client.name}{client.tax_id ? ` (${client.tax_id})` : ""}</option>
                          ))}
                        </select>
                        <button className="button ghost" onClick={() => setInvoiceClientMode("manual")} type="button" style={{ fontSize: 12, padding: "2px 6px", marginTop: 4 }}>Escribir manualmente</button>
                      </>
                    ) : (
                      <>
                        <input value={invoiceData.client_name} onChange={(event) => setInvoiceData({ ...invoiceData, client_name: event.target.value })} placeholder="Nombre o razón social" />
                        <button className="button ghost" onClick={() => setInvoiceClientMode("select")} type="button" style={{ fontSize: 12, padding: "2px 6px", marginTop: 4 }}>Seleccionar cliente</button>
                      </>
                    )}
                  </label>
                  <label>
                    RFC
                    <input value={invoiceData.client_rfc} onChange={(event) => setInvoiceData({ ...invoiceData, client_rfc: event.target.value })} />
                  </label>
                  <label>
                    Correo electrónico
                    <input value={invoiceData.client_email} onChange={(event) => setInvoiceData({ ...invoiceData, client_email: event.target.value })} />
                  </label>
                  <label>
                    Teléfono
                    <input value={invoiceData.client_phone} onChange={(event) => setInvoiceData({ ...invoiceData, client_phone: event.target.value })} />
                  </label>
                  <label>
                    Uso CFDI
                    <select value={invoiceData.cfdi_use} onChange={(event) => setInvoiceData({ ...invoiceData, cfdi_use: event.target.value })}>
                      <option value="G01">G01 — Adquisición de mercancías</option>
                      <option value="G02">G02 — Devoluciones, descuentos o bonificaciones</option>
                      <option value="G03">G03 — Gastos en general</option>
                      <option value="I01">I01 — Construcciones</option>
                      <option value="I02">I02 — Mobiliario y equipo de oficina</option>
                      <option value="I03">I03 — Equipo de transporte</option>
                      <option value="I04">I04 — Equipo de cómputo y accesorios</option>
                      <option value="I08">I08 — Otra maquinaria y equipo</option>
                      <option value="D01">D01 — Honorarios médicos, dentales y gastos hospitalarios</option>
                      <option value="D10">D10 — Pagos por servicios educativos</option>
                      <option value="S01">S01 — Sin efectos fiscales</option>
                      <option value="CP01">CP01 — Pagos</option>
                      <option value="CN01">CN01 — Nómina</option>
                    </select>
                  </label>
                  <label>
                    Régimen fiscal receptor
                    <select value={invoiceData.client_tax_regime} onChange={(event) => setInvoiceData({ ...invoiceData, client_tax_regime: event.target.value })}>
                      <option value="601">601 — General de Ley Personas Morales</option>
                      <option value="603">603 — Personas Morales con Fines no Lucrativos</option>
                      <option value="605">605 — Sueldos y Salarios e Ingresos Asimilados a Salarios</option>
                      <option value="606">606 — Arrendamiento</option>
                      <option value="607">607 — Régimen de Enajenación o Adquisición de Bienes</option>
                      <option value="608">608 — Demás ingresos</option>
                      <option value="610">610 — Residentes en el Extranjero sin Establecimiento Permanente en México</option>
                      <option value="611">611 — Ingresos por Dividendos (socios y accionistas)</option>
                      <option value="612">612 — Personas Físicas con Actividades Empresariales y Profesionales</option>
                      <option value="614">614 — Ingresos por intereses</option>
                      <option value="615">615 — Régimen de los ingresos por obtención de premios</option>
                      <option value="616">616 — Sin obligaciones fiscales</option>
                      <option value="620">620 — Sociedades Cooperativas de Producción que optan por diferir sus ingresos</option>
                      <option value="621">621 — Incorporación Fiscal</option>
                      <option value="622">622 — Actividades Agrícolas, Ganaderas, Silvícolas y Pesqueras</option>
                      <option value="623">623 — Opcional para Grupos de Sociedades</option>
                      <option value="624">624 — Coordinados</option>
                      <option value="625">625 — Régimen de las Actividades Empresariales con ingresos a través de Plataformas Tecnológicas</option>
                      <option value="626">626 — Régimen Simplificado de Confianza (RESICO)</option>
                    </select>
                  </label>
                </div>
                <div className="info-card">
                  <h3>Detalle factura</h3>
                  <p>Subtotal: {currency(total)}</p>
                  <p>IVA: {currency(invoiceTax)}</p>
                  <p>Total: {currency(total + invoiceTax)}</p>
                  <p>Metodo de pago: {getPaymentMethodLabel(paymentMethod)}</p>
                </div>
              </div>
            ) : null}

            {!canUseCredit ? (
              <div className="warning-box">
                <p>Credito y Cobranza no esta disponible para el giro Dentista.</p>
              </div>
            ) : null}

            {requiresAdministrativeInvoice ? (
              <div className="warning-box">
                <p>La venta creará una factura administrativa pendiente.</p>
              </div>
            ) : null}

            <div ref={checkoutAlertRef} role="alert">
              {checkoutError ? <p className="error-text">{checkoutError}</p> : null}
              {saleConflict ? (
                <SaleConflictNotice
                  disabled={confirmSaleLoading || !hasValidCashReceived}
                  onChargeAsNew={() => {
                    saleKeyRef.current = "";
                    submitCheckout();
                  }}
                  sale={saleConflict}
                />
              ) : null}
            </div>

            <div className="inline-actions modal-actions-end">
              <button className="button ghost" onClick={() => setShowCheckoutModal(false)} type="button">Cancelar</button>
              <button
                className="button"
                disabled={confirmSaleLoading || !hasValidCashReceived || (saleType === "invoice" && !canUseInvoice)}
                onClick={submitCheckout}
                type="button"
              >
                {confirmSaleLoading ? "Procesando..." : "Finalizar venta"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
