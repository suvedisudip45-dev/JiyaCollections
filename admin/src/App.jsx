/* eslint-disable react/prop-types */
import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { clearAuthTokens, getAccessToken, getRefreshTokenExpiresAt } from "./auth/tokenStorage";
import { PermissionsProvider, usePermissions } from "./auth/PermissionsContext";
import Navbar from "./components/Navbar";
import CookieConsent from "./components/CookieConsent";
import Sidebar from "./components/Sidebar";
import Breadcrumbs from "./components/Breadcrumbs";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import Add from "./pages/Add";
import List from "./pages/List";
import StorefrontCollections from "./pages/StorefrontCollections";
import Orders, { AdminOrderDetail } from "./pages/Orders";
import Categories from "./pages/Categories";
import ComboBundles from "./pages/ComboBundles";
import Reviews from "./pages/Reviews";
import ShippingSettings from "./pages/ShippingSettings";
import PlatformFeatureSettings from "./pages/PlatformFeatureSettings";
import StorefrontContentSettings from "./pages/StorefrontContentSettings";
import Customers from "./pages/Customers";
import CustomerDetail from "./pages/CustomerDetail";
import LoyaltyLevels from "./pages/LoyaltyLevels";
import GiftPromotions from "./pages/GiftPromotions";
import CreateOrder from "./pages/CreateOrder";
import SpecialOffers from "./pages/SpecialOffers";
import Inventory from "./pages/Inventory";
import CogsCalculator from "./pages/CogsCalculator";
import Login from "./components/Login";
import ChangePassword from "./pages/ChangePassword";
import FinanceDashboard from "./pages/FinanceDashboard";
import TreasuryCash from "./pages/TreasuryCash";
import AssetManagement from "./pages/AssetManagement";
import PartnershipEquity from "./pages/PartnershipEquity";
import TaxCompliance from "./pages/TaxCompliance";
import NepaliCalendar from "./pages/NepaliCalendar";
import ReturnsManagement from "./pages/ReturnsManagement";
import ExpenseManagement from "./pages/ExpenseManagement";
import FinancialStatements from "./pages/FinancialStatements";
import PayablesReceivables from "./pages/PayablesReceivables";
import ChartOfAccounts from "./pages/ChartOfAccounts";
import JournalEntries from "./pages/JournalEntries";
import AccountingApprovals from "./pages/AccountingApprovals";
import GeneralLedger from "./pages/GeneralLedger";
import TrialBalance from "./pages/TrialBalance";
import FiscalPeriods from "./pages/FiscalPeriods";
import AccountingHealth from "./pages/AccountingHealth";
import Manufacturers from "./pages/Manufacturers";
import ManufacturerDetail from "./pages/ManufacturerDetail";
import LocationPricing from "./pages/LocationPricing";
import OrderAssignments from "./pages/OrderAssignments";
import DeliveryMonitor from "./pages/DeliveryMonitor";
import NcmDeliveries from "./pages/NcmDeliveries";
import SelfDeliveries from "./pages/SelfDeliveries";
import NcmTools from "./pages/NcmTools";
import ManufacturerInventoryMonitor from "./pages/ManufacturerInventoryMonitor";
import ManufacturerProductionRequests from "./pages/ManufacturerProductionRequests";
import DistributorApplications from "./pages/DistributorApplications";
import DistributorDirectory from "./pages/DistributorDirectory";
import DistributorDetail from "./pages/DistributorDetail";
import InventoryLedgerAudit from "./pages/InventoryLedgerAudit";
import StockTransfers from "./pages/StockTransfers";
import AdminGoods from "./pages/AdminGoods";
import StoryLetterLibrary from "./pages/StoryLetterLibrary";
import MarketingCards from "./pages/MarketingCards";
import MarketingPartnerDetail from "./pages/MarketingPartnerDetail";
import ProductAnalytics from "./pages/ProductAnalytics";
import DiscountAnalytics from "./pages/DiscountAnalytics";
import AccessUsers from "./pages/AccessUsers";
import AccessDrivers from "./pages/AccessDrivers";
import AccessRoles from "./pages/AccessRoles";
import AccessPermissions from "./pages/AccessPermissions";
import AuditHistory from "./pages/AuditHistory";
import NotFound from "./pages/NotFound";
import { ADMIN_ROUTE_PERMISSIONS, canAccessAdminRoute } from "./auth/adminRoutePermissions";
import { ToastContainer, toast } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import { installApiLogging } from "./api/apiLogger";
import { installAuthInterceptor } from "./api/authInterceptor";
import { BrandingProvider } from "./context/BrandingContext";

installApiLogging(axios);
installAuthInterceptor();

export const backendUrl = String(import.meta.env.VITE_BACKEND_URL || "").replace(/\/+$/, "");
export const currency = "Rs ";

const AccessRoute = ({ requiredPermissions, children }) => {
  const { canAny } = usePermissions();
  if (!Array.isArray(requiredPermissions) || requiredPermissions.length === 0) {
    return <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-5 text-sm text-rose-900">Access permissions are not configured for this page.</div>;
  }
  if (canAccessAdminRoute(requiredPermissions, canAny)) return children;
  return <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">You do not have permission to access this page.</div>;
};

const withPermission = (path, element) => (
  <AccessRoute requiredPermissions={ADMIN_ROUTE_PERMISSIONS[path]}>{element}</AccessRoute>
);

const App = () => {
  const navigate = useNavigate();
  const [token, setToken] = useState(() => getAccessToken());
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const [authLoading, setAuthLoading] = useState(() => getRefreshTokenExpiresAt() > Date.now());
  const [sessionAccount, setSessionAccount] = useState(null);
  const [permissions, setPermissions] = useState([]);
  const [passwordChangeRequired, setPasswordChangeRequired] = useState(false);
  const sessionValidated = useRef(false);

  useEffect(() => {
    const updateToken = (event) => {
      if (event.detail?.accessToken) setToken(event.detail.accessToken);
    };
    const clearToken = () => {
      setToken("");
      setAuthLoading(false);
    };
    const finishSessionRestore = () => setAuthLoading(false);
    window.addEventListener("auth:tokens-updated", updateToken);
    window.addEventListener("auth:tokens-cleared", clearToken);
    window.addEventListener("auth:session-restore-failed", finishSessionRestore);
    return () => {
      window.removeEventListener("auth:tokens-updated", updateToken);
      window.removeEventListener("auth:tokens-cleared", clearToken);
      window.removeEventListener("auth:session-restore-failed", finishSessionRestore);
    };
  }, []);

  useEffect(() => {
    let active = true;
    if (!token) {
      if (getRefreshTokenExpiresAt() > Date.now()) {
        setAuthLoading(true);
        return () => {
          active = false;
        };
      }
      sessionValidated.current = false;
      setSessionAccount(null);
      setPermissions([]);
      setPasswordChangeRequired(false);
      setAuthLoading(false);
      return () => {
        active = false;
      };
    }
    if (sessionValidated.current) {
      setAuthLoading(false);
      return () => {
        active = false;
      };
    }

    setAuthLoading(true);
      axios.get(`${backendUrl}/api/auth/me`, {
        headers: {
          Authorization: `Bearer ${token}`,
          token,
        },
      }).then((response) => {
        if (!response.data?.success || response.data?.account?.role?.toUpperCase() !== "ADMIN") {
          throw new Error("An active admin session is required.");
        }
        if (active) {
          sessionValidated.current = true;
          setSessionAccount({
            ...response.data.account,
            profile: response.data.profile || null,
          });
          setPermissions(response.data.account.permissions || []);
          setPasswordChangeRequired(Boolean(response.data.account.mustChangePassword));
        }
      }).catch((error) => {
        sessionValidated.current = false;
        clearAuthTokens();
        if (active) {
          toast.error(error?.response?.data?.message || error?.message || "Session validation failed. Please sign in again.");
          setToken("");
          setSessionAccount(null);
          setPermissions([]);
          setPasswordChangeRequired(false);
        }
      }).finally(() => {
        if (active) setAuthLoading(false);
      });

      return () => {
        active = false;
      };
    }, [token]);

    const isCheckingSession = authLoading || (Boolean(token) && !sessionValidated.current);

    return (
      <BrandingProvider>
        <div className="admin-shell min-h-screen bg-surface-base">
          <ToastContainer />
          <CookieConsent />
          {
            isCheckingSession?(
        <div className = "min-h-[70vh] flex items-center justify-center text-sm text-slate-500" > Checking session...</div>
    ) : token === "" ? (
      <Login setToken={setToken} />
    ) : (
      <PermissionsProvider account={sessionAccount} permissions={permissions}>
        <Navbar
          token={token}
          setToken={setToken}
          onProfileImageUpdated={(profileImageUrl) => {
            setSessionAccount((account) => account ? { ...account, profileImageUrl } : account);
          }}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
        />
        {passwordChangeRequired ? (
          <main className="min-h-[calc(100vh-65px)] p-4 sm:p-6 lg:p-8">
            <div className="max-w-7xl mx-auto">
              <ChangePassword
                token={token}
                forced
                onPasswordChanged={() => {
                  setPasswordChangeRequired(false);
                  navigate("/list", { replace: true });
                }}
              />
            </div>
          </main>
        ) : (
          <div className="flex w-full min-h-[calc(100vh-65px)]">
            <Sidebar isOpen={sidebarOpen} onClose={closeSidebar} />
            <main className="min-w-0 flex-1 overflow-x-hidden bg-surface-base p-4 sm:p-6 lg:p-8">
              <div className="max-w-7xl mx-auto">
                <Breadcrumbs />
                <Routes>
                  <Route path="/" element={<Navigate to="/orders" replace />} />
                  <Route path="/finance" element={withPermission("/finance", <FinanceDashboard token={token} />)} />
                  <Route path="/treasury" element={withPermission("/treasury", <TreasuryCash token={token} />)} />
                  <Route path="/assets" element={withPermission("/assets", <AssetManagement token={token} />)} />
                  <Route path="/partners" element={withPermission("/partners", <PartnershipEquity token={token} />)} />
                  <Route path="/expenses" element={withPermission("/expenses", <ExpenseManagement token={token} />)} />
                  <Route path="/tax" element={withPermission("/tax", <TaxCompliance token={token} />)} />
                  <Route path="/nepali-calendar" element={withPermission("/nepali-calendar", <NepaliCalendar token={token} />)} />
                  <Route path="/returns" element={withPermission("/returns", <ReturnsManagement token={token} />)} />
                  <Route path="/payables" element={withPermission("/payables", <PayablesReceivables token={token} />)} />
                  <Route path="/statements" element={withPermission("/statements", <FinancialStatements token={token} />)} />
                  <Route path="/chart-of-accounts" element={withPermission("/chart-of-accounts", <ChartOfAccounts token={token} />)} />
                  <Route path="/journal-entries" element={withPermission("/journal-entries", <JournalEntries token={token} />)} />
                  <Route path="/accounting-approvals" element={withPermission("/accounting-approvals", <AccountingApprovals token={token} />)} />
                  <Route path="/general-ledger" element={withPermission("/general-ledger", <GeneralLedger token={token} />)} />
                  <Route path="/trial-balance" element={withPermission("/trial-balance", <TrialBalance token={token} />)} />
                  <Route path="/fiscal-periods" element={withPermission("/fiscal-periods", <FiscalPeriods token={token} />)} />
                  <Route path="/accounting-health" element={withPermission("/accounting-health", <AccountingHealth token={token} />)} />
                  <Route path="/add" element={withPermission("/add", <Add token={token} />)} />
                  <Route path="/list" element={withPermission("/list", <List token={token} />)} />
                  <Route path="/collections" element={withPermission("/collections", <StorefrontCollections token={token} />)} />
                  <Route path="/inventory" element={withPermission("/inventory", <Inventory token={token} />)} />
                  <Route path="/cogs" element={withPermission("/cogs", <CogsCalculator token={token} />)} />
                  <Route path="/special-offers" element={withPermission("/special-offers", <SpecialOffers token={token} />)} />
                  <Route path="/create-order" element={withPermission("/create-order", <CreateOrder token={token} />)} />
                  <Route path="/add-order" element={withPermission("/add-order", <CreateOrder token={token} />)} />
                  <Route path="/orders" element={withPermission("/orders", <Orders token={token} />)} />
                  <Route path="/orders/:orderId" element={withPermission("/orders", <AdminOrderDetail token={token} />)} />
                  <Route path="/product-analytics" element={withPermission("/product-analytics", <ProductAnalytics token={token} />)} />
                  <Route path="/discount-analytics" element={withPermission("/discount-analytics", <DiscountAnalytics token={token} />)} />
                  <Route path="/order-assignments" element={withPermission("/order-assignments", <OrderAssignments token={token} />)} />
                  <Route path="/delivery-monitor" element={withPermission("/delivery-monitor", <DeliveryMonitor token={token} />)} />
                  <Route path="/ncm-deliveries" element={withPermission("/ncm-deliveries", <NcmDeliveries token={token} />)} />
                  <Route path="/self-deliveries" element={withPermission("/self-deliveries", <SelfDeliveries token={token} />)} />
                  <Route path="/ncm-tools" element={withPermission("/ncm-tools", <NcmTools token={token} />)} />
                  <Route path="/manufacturers" element={withPermission("/manufacturers", <Manufacturers token={token} />)} />
                  <Route path="/manufacturers/:manufacturerId" element={withPermission("/manufacturers/:manufacturerId", <ManufacturerDetail token={token} />)} />
                  <Route path="/location-pricing" element={withPermission("/location-pricing", <LocationPricing token={token} />)} />
                  <Route path="/manufacturer-inventory" element={withPermission("/manufacturer-inventory", <ManufacturerInventoryMonitor token={token} />)} />
                  <Route path="/manufacturer-production" element={withPermission("/manufacturer-production", <ManufacturerProductionRequests token={token} />)} />
                  <Route path="/distributor-applications" element={withPermission("/distributor-applications", <DistributorApplications token={token} />)} />
                  <Route path="/distributors" element={withPermission("/distributors", <DistributorDirectory token={token} />)} />
                  <Route path="/distributors/:distributorId" element={withPermission("/distributors/:distributorId", <DistributorDetail token={token} />)} />
                  <Route path="/inventory-ledger" element={withPermission("/inventory-ledger", <InventoryLedgerAudit token={token} />)} />
                  <Route path="/stock-transfers" element={withPermission("/stock-transfers", <StockTransfers token={token} />)} />
                  <Route path="/stock-transfers/:transferId" element={withPermission("/stock-transfers", <StockTransfers token={token} />)} />
                  <Route path="/admin-goods" element={withPermission("/admin-goods", <AdminGoods token={token} />)} />
                  <Route path="/marketing-cards" element={withPermission("/marketing-cards", <MarketingCards token={token} />)} />
                  <Route path="/marketing-partners/:partnerId" element={withPermission("/marketing-partners/:partnerId", <MarketingPartnerDetail token={token} />)} />
                  <Route path="/customers" element={withPermission("/customers", <Customers token={token} />)} />
                  <Route path="/customers/:customerId" element={withPermission("/customers/:customerId", <CustomerDetail token={token} />)} />
                  <Route path="/loyalty-levels" element={withPermission("/loyalty-levels", <LoyaltyLevels token={token} />)} />
                  <Route path="/gift-promotions" element={withPermission("/gift-promotions", <GiftPromotions token={token} />)} />
                  <Route path="/categories" element={withPermission("/categories", <Categories token={token} />)} />
                  <Route path="/combo-bundles" element={withPermission("/combo-bundles", <ComboBundles token={token} />)} />
                  <Route path="/reviews" element={withPermission("/reviews", <Reviews token={token} />)} />
                  <Route path="/story-letter-library" element={withPermission("/story-letter-library", <StoryLetterLibrary token={token} />)} />
                  <Route path="/shipping" element={withPermission("/shipping", <ShippingSettings token={token} />)} />
                  <Route path="/platform-features" element={withPermission("/platform-features", <PlatformFeatureSettings token={token} />)} />
                  <Route path="/storefront-content" element={withPermission("/storefront-content", <StorefrontContentSettings token={token} />)} />
                  <Route path="/change-password" element={<ChangePassword token={token} />} />
                  <Route path="/access-control/users" element={withPermission("/access-control/users", <AccessUsers token={token} />)} />
                  <Route path="/access-control/drivers" element={withPermission("/access-control/drivers", <AccessDrivers token={token} />)} />
                  <Route path="/access-control/roles" element={withPermission("/access-control/roles", <AccessRoles token={token} />)} />
                  <Route path="/access-control/permissions" element={withPermission("/access-control/permissions", <AccessPermissions token={token} />)} />
                  <Route path="/audit-history" element={withPermission("/audit-history", <AuditHistory token={token} />)} />
                  <Route path="*" element={<NotFound />} />
                </Routes>
              </div>
            </main>
          </div>
        )}
      </PermissionsProvider>
    )
  }
      </div >
    </BrandingProvider>
  );
};


export default App;
