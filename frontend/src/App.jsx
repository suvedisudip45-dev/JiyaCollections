/* eslint-disable no-unused-vars */
/* eslint-disable react/prop-types */
import React, { useContext, useLayoutEffect } from "react";
import { Routes, Route, Navigate, Outlet, useLocation } from "react-router-dom";
import Home from "./pages/Home";
import Collection from "./pages/Collection";
import StorefrontCollections from "./pages/StorefrontCollections";
import ComboBundle from "./pages/ComboBundle";
import ComboBundleDirectory from "./components/ComboBundleDirectory";
import About from "./pages/About";
import LegalPolicyPage from "./pages/LegalPolicyPage";
import Contact from "./pages/Contact";
import Product from "./pages/Product";
import Cart from "./pages/Cart";
import Login from "./pages/Login";
import PlaceOrder from "./pages/PlaceOrder";
import Orders from "./pages/Orders";
import Profile from "./pages/Profile";
import Navbar from "./components/Navbar";
import Breadcrumbs from "./components/Breadcrumbs";
import Footer from "./components/Footer";
import CookieConsent from "./components/CookieConsent";
import SearchBar from "./components/SearchBar";
import CustomerContactRequired from "./components/CustomerContactRequired";
import { ToastContainer, toast } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import Wishlist from "./pages/Wishlist";
import MarketingCards from "./pages/MarketingCards";
import { ShopContext } from "./context/ShopContext";
import { installAuthInterceptor } from "./api/authInterceptor";
import SeoHead from "./components/SeoHead";

installAuthInterceptor();

const CustomerOnly = () => {
  const { token } = useContext(ShopContext);
  return token ? <Outlet /> : <Navigate to="/" replace />;
};

const FeatureRoute = ({ enabled, children }) => {
  if (enabled === undefined) return null;
  return enabled ? children : <Navigate to="/" replace />;
};

const App = () => {
  const { platformFeatures, theme, customerContactRequired } = useContext(ShopContext);
  const location = useLocation();
  const { pathname } = location;

  useLayoutEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [location.key]);

  const privatePageNames = {
    "/cart": "Shopping cart",
    "/login": "Customer account",
    "/place-order": "Checkout",
    "/orders": "Your orders",
    "/profile": "Your profile",
    "/wishlist": "Your wishlist",
    "/marketing-cards": "Card Scan",
  };
  const privatePageName = privatePageNames[pathname];

  return (
    <div className="fashion-shell min-h-screen">
      {privatePageName && (
        <SeoHead
          title={`${privatePageName} | Pokhara Threads`}
          description="Customer account page for Pokhara Threads."
          path={pathname}
          noindex
        />
      )}
      <ToastContainer
        theme={theme}
        toastClassName="storefront-toast"
        progressClassName="storefront-toast-progress"
        closeButtonClassName="storefront-toast-close"
      />
      {customerContactRequired && <CustomerContactRequired />}
      <Navbar />
      <SearchBar />
      <main className="storefront-main">
        {pathname !== "/" && <Breadcrumbs />}
        <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/shop" element={<Collection />} />
        <Route path="/collection" element={<Navigate to="/shop" replace />} />
        <Route path="/collections" element={<StorefrontCollections />} />
        <Route path="/collections/:slug" element={<StorefrontCollections />} />
        <Route path="/combo-bundles" element={<ComboBundleDirectory />} />
        <Route path="/combo-bundles/:slug" element={<ComboBundle />} />
        <Route path="/about" element={<About />} />
        <Route path="/terms-and-conditions" element={<LegalPolicyPage />} />
        <Route path="/privacy-policy" element={<LegalPolicyPage />} />
        <Route path="/contact" element={<Contact />} />
        <Route path="/product/:productId" element={<Product />} />
        <Route path="/cart" element={<Cart />} />
        <Route path="/login" element={<Login />} />
        <Route path="/marketing-cards" element={<MarketingCards />} />
        <Route element={<CustomerOnly />}>
          <Route path="place-order" element={<PlaceOrder />} />
          <Route path="orders" element={<Orders />} />
          <Route path="profile" element={<Profile />} />
        </Route>
        <Route path="/wishlist" element={<Wishlist />} />
        </Routes>
      </main>
      <Footer />
      <CookieConsent />
    </div>
  );
};

export default App;
