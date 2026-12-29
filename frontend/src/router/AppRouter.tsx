import { BrowserRouter, Route, Routes } from "react-router-dom";
import { ProtectedRoute } from "../components/ProtectedRoute";
import { useAuth } from "../context/AuthContext";
import { AppLayout } from "../layouts/AppLayout";
import { DashboardPage } from "../pages/DashboardPage";
import { ClientsPage } from "../pages/ClientsPage";
import { CreditCollectionsPage } from "../pages/CreditCollectionsPage";
import { GrossProfitReportPage } from "../pages/GrossProfitReportPage";
import { DailyCutPage } from "../pages/DailyCutPage";
import { FinancesPage } from "../pages/FinancesPage";
import { LoginPage } from "../pages/LoginPage";
import { MedicalAppointmentsPage } from "../pages/MedicalAppointmentsPage";
import { MedicalConsultationsPage } from "../pages/MedicalConsultationsPage";
import { PrescriptionCheckoutPage } from "../pages/PrescriptionCheckoutPage";
import { PrescriptionCheckoutQueuePage } from "../pages/PrescriptionCheckoutQueuePage";
import { CarnetPage } from "../pages/CarnetPage";
import { CardexPage } from "../pages/CardexPage";
import { NotFoundPage } from "../pages/NotFoundPage";
import { PatientsPage } from "../pages/PatientsPage";
import { AlertsPage } from "../pages/AlertsPage";
import { ProfilePage } from "../pages/ProfilePage";
import { ProductsPage } from "../pages/ProductsPage";
import { ProductUpdateRequestsPage } from "../pages/ProductUpdateRequestsPage";
import { RematePage } from "../pages/RematePage";
import { RemindersPage } from "../pages/RemindersPage";
import { RestockHistoryPage } from "../pages/RestockHistoryPage";
import { SalesHistoryPage } from "../pages/SalesHistoryPage";
import { SalesPage } from "../pages/SalesPage";
import { ServicesPage } from "../pages/ServicesPage";
import { UsersPage } from "../pages/UsersPage";
import { SuppliersPage } from "../pages/SuppliersPage";
import { BusinessesPage } from "../pages/BusinessesPage";
import { FinancialDashboardPage } from "../pages/FinancialDashboardPage";
import { BranchesPage } from "../pages/BranchesPage";
import { OnboardingBundleStartPage } from "../pages/OnboardingBundleStartPage";
import { OnboardingBundleReviewPage } from "../pages/OnboardingBundleReviewPage";
import { OnboardingBundleDonePage } from "../pages/OnboardingBundleDonePage";
import { InvoicesPage } from "../pages/InvoicesPage";
import { RestaurantAdminPage } from "../pages/RestaurantAdminPage";
import { RestaurantMapPage } from "../pages/RestaurantMapPage";
import { RestaurantOrderPage } from "../pages/RestaurantOrderPage";
import { RestaurantReturnsPage } from "../pages/RestaurantReturnsPage";
import { KdsPage } from "../pages/KdsPage";
import { ForgotPasswordPage } from "../pages/ForgotPasswordPage";
import { ResetPasswordPage } from "../pages/ResetPasswordPage";
import { PublicMenuPage } from "../pages/PublicMenuPage";
import { CLINICAL_POS_TYPES } from "../utils/domainEnums";
import { ROUTE_ROLES } from "../utils/roles";
import { getDefaultRouteForUser } from "../utils/navigation";
import { POS_TYPE_OPTIONS, controlsStock } from "../utils/pos";
import { Navigate } from "react-router-dom";

// Reabastecer solo existe en giros que controlan existencias (Restaurante queda fuera).
const STOCK_CONTROL_POS_TYPES = POS_TYPE_OPTIONS.map((option) => option.value).filter((posType) => controlsStock(posType));

function RoleHomeRedirect() {
  const { user } = useAuth();

  return <Navigate replace to={getDefaultRouteForUser(user?.role, user?.pos_type)} />;
}

export function AppRouter() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/menu/:slug" element={<PublicMenuPage />} />
        <Route element={<ProtectedRoute />}>
          <Route element={<AppLayout />}>
            <Route path="/" element={<RoleHomeRedirect />} />
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.sales]} />}>
              <Route path="/sales" element={<SalesPage />} />
              <Route path="/retail/sales" element={<SalesPage />} />
              <Route path="/health/sales/food" element={<SalesPage />} />
              <Route path="/health/sales/accessories" element={<SalesPage />} />
              <Route path="/health/sales/medications" element={<SalesPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.sales]} posTypes={[...CLINICAL_POS_TYPES]} />}>
              <Route path="/prescription-checkout-requests" element={<PrescriptionCheckoutQueuePage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management, "gerente", "cajero"]} posTypes={STOCK_CONTROL_POS_TYPES} />}>
              <Route path="/products/restock" element={<ProductsPage />} />
              <Route path="/products/restock/history" element={<RestockHistoryPage />} />
              <Route path="/retail/products/restock" element={<ProductsPage />} />
              <Route path="/retail/products/restock/history" element={<RestockHistoryPage />} />
              <Route path="/health/products/food/restock" element={<ProductsPage />} />
              <Route path="/health/products/food/restock/history" element={<RestockHistoryPage />} />
              <Route path="/health/products/accessories/restock" element={<ProductsPage />} />
              <Route path="/health/products/accessories/restock/history" element={<RestockHistoryPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management, "gerente", "cajero"]} posTypes={["Farmacia", "FarmaciaConsultorio", "ClinicaChica", "Veterinaria", "Dentista"]} />}>
              <Route path="/health/products/medications/restock" element={<ProductsPage />} />
              <Route path="/health/products/medications/restock/history" element={<RestockHistoryPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management, ...ROUTE_ROLES.gerente]} posTypes={["Farmacia", "FarmaciaConsultorio", "ClinicaChica", "Veterinaria", "Dentista"]} />}>
              <Route path="/health/products/medications" element={<ProductsPage />} />
              <Route path="/health/products/medications/new" element={<ProductsPage />} />
            </Route>
            <Route path="/reminders" element={<RemindersPage />} />
            <Route path="/reminders/calendar" element={<RemindersPage />} />
            <Route path="/retail/admin/reminders" element={<RemindersPage />} />
            <Route path="/retail/admin/reminders/calendar" element={<RemindersPage />} />
            <Route path="/health/admin/reminders" element={<RemindersPage />} />
            <Route path="/health/admin/reminders/calendar" element={<RemindersPage />} />
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.users]} />}>
              <Route path="/users" element={<UsersPage />} />
              <Route path="/retail/admin/users" element={<UsersPage />} />
              <Route path="/health/admin/users" element={<UsersPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management]} />}>
              <Route path="/onboarding/bundle" element={<OnboardingBundleStartPage />} />
              <Route path="/onboarding/bundle/review" element={<OnboardingBundleReviewPage />} />
              <Route path="/onboarding/bundle/done" element={<OnboardingBundleDonePage />} />
              <Route path="/branches" element={<BranchesPage />} />
              <Route path="/retail/admin/branches" element={<BranchesPage />} />
              <Route path="/health/admin/branches" element={<BranchesPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.dailyCut]} />}>
              <Route path="/daily-cut" element={<DailyCutPage />} />
              <Route path="/retail/admin/daily-cut" element={<DailyCutPage />} />
              <Route path="/health/admin/daily-cut" element={<DailyCutPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management, ...ROUTE_ROLES.clinical, ...ROUTE_ROLES.gerente]} />}>
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/retail/admin/summary" element={<DashboardPage />} />
              <Route path="/health/admin/summary" element={<DashboardPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management, "gerente", "cajero"]} posTypes={STOCK_CONTROL_POS_TYPES} />}>
              <Route path="/health/products/restock" element={<ProductsPage />} />
              <Route path="/health/products/restock/history" element={<RestockHistoryPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.sales, ...ROUTE_ROLES.management]} />}>
              <Route path="/health/sales" element={<SalesPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management, ...ROUTE_ROLES.clinical, ...ROUTE_ROLES.gerente]} />}>
              <Route path="/health/products" element={<ProductsPage />} />
              <Route path="/health/products/new" element={<ProductsPage />} />
              <Route path="/health/suppliers" element={<SuppliersPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.sales, ...ROUTE_ROLES.management]} />}>
              <Route path="/product-update-requests" element={<ProductUpdateRequestsPage />} />
              <Route path="/retail/admin/approvals" element={<ProductUpdateRequestsPage />} />
              <Route path="/health/admin/approvals" element={<ProductUpdateRequestsPage />} />
            </Route>
            {/* Perfil y Alertas: sin gerente (no debe ver banco ni suscripción). */}
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management, ...ROUTE_ROLES.clinical]} />}>
              <Route path="/alertas" element={<AlertsPage />} />
              <Route path="/profile" element={<ProfilePage />} />
              <Route path="/retail/admin/profile" element={<ProfilePage />} />
              <Route path="/health/admin/profile" element={<ProfilePage />} />
              <Route path="/health/doctor/profile" element={<ProfilePage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.management, ...ROUTE_ROLES.clinical, ...ROUTE_ROLES.gerente]} />}>
              <Route path="/products" element={<ProductsPage />} />
              <Route path="/products/new" element={<ProductsPage />} />
              <Route path="/retail/products" element={<ProductsPage />} />
              <Route path="/retail/products/new" element={<ProductsPage />} />
              <Route path="/health/products/food" element={<ProductsPage />} />
              <Route path="/health/products/food/new" element={<ProductsPage />} />
              <Route path="/health/products/accessories" element={<ProductsPage />} />
              <Route path="/health/products/accessories/new" element={<ProductsPage />} />
              <Route path="/suppliers" element={<SuppliersPage />} />
              <Route path="/retail/suppliers" element={<SuppliersPage />} />
              <Route path="/health/suppliers/food" element={<SuppliersPage />} />
              <Route path="/health/suppliers/accessories" element={<SuppliersPage />} />
              <Route path="/health/suppliers/medications" element={<SuppliersPage />} />
              <Route path="/remate" element={<RematePage />} />
              <Route path="/sales-history" element={<SalesHistoryPage />} />
              <Route path="/retail/history" element={<SalesHistoryPage />} />
              <Route path="/credit-collections" element={<CreditCollectionsPage />} />
              <Route path="/retail/admin/credit-collections" element={<CreditCollectionsPage />} />
              <Route path="/health/admin/credit-collections" element={<CreditCollectionsPage />} />
              <Route path="/gross-profit" element={<GrossProfitReportPage />} />
              <Route path="/retail/admin/gross-profit" element={<GrossProfitReportPage />} />
              <Route path="/health/admin/gross-profit" element={<GrossProfitReportPage />} />
              <Route path="/finances" element={<FinancesPage />} />
              <Route path="/retail/admin/finances" element={<FinancesPage />} />
              <Route path="/health/admin/finances" element={<FinancesPage />} />
              <Route path="/services" element={<ServicesPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.appointments]} />}>
              <Route path="/medical-appointments" element={<MedicalAppointmentsPage />} />
              <Route path="/health/appointments/medica" element={<MedicalAppointmentsPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.clinical]} />}>
              <Route path="/clients" element={<ClientsPage />} />
              <Route path="/health/clients" element={<ClientsPage />} />
              <Route path="/patients" element={<PatientsPage />} />
              <Route path="/health/patients" element={<PatientsPage />} />
              <Route path="/health/appointments/estetica" element={<MedicalAppointmentsPage />} />
              <Route path="/medical-consultations" element={<MedicalConsultationsPage />} />
              <Route path="/health/consultations" element={<MedicalConsultationsPage />} />
              <Route path="/health/consultations/recetas" element={<MedicalConsultationsPage />} />
              <Route path="/health/consultations/checkout" element={<PrescriptionCheckoutPage />} />
              <Route path="/medical-history" element={<Navigate replace to="/health/medical-history/carnet" />} />
              <Route path="/health/medical-history/carnet" element={<CarnetPage />} />
              <Route path="/health/medical-history/calendar" element={<Navigate replace to="/health/admin/reminders/calendar" />} />
              <Route path="/health/medical-history/cardex" element={<CardexPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.invoices]} />}>
              <Route path="/invoices" element={<InvoicesPage />} />
              <Route path="/retail/admin/invoices" element={<InvoicesPage />} />
              <Route path="/health/admin/invoices" element={<InvoicesPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.businesses]} />}>
              <Route path="/businesses" element={<BusinessesPage />} />
              <Route path="/retail/admin/businesses" element={<BusinessesPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.financialDashboard]} />}>
              <Route path="/admin/dashboard" element={<FinancialDashboardPage />} />
            </Route>
            <Route element={<ProtectedRoute posTypes={["Restaurante"]} />}>
              <Route path="/restaurant/map" element={<RestaurantMapPage />} />
              <Route path="/restaurant/orders/:orderId" element={<RestaurantOrderPage />} />
              <Route path="/restaurant/kds" element={<KdsPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={[...ROUTE_ROLES.restaurantStaff]} posTypes={["Restaurante"]} />}>
              <Route path="/restaurant/returns" element={<RestaurantReturnsPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={["superusuario", "superadmin", "admin"]} posTypes={["Restaurante"]} />}>
              <Route path="/restaurant/admin" element={<RestaurantAdminPage />} />
            </Route>
          </Route>
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </BrowserRouter>
  );
}
