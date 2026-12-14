import React, { createContext, useContext, useState, useEffect, useCallback } from "react";
import { authApi } from "../api/auth";
import api, { getErrorMessage } from "../api/client";
import { clearAuthTokens, getAccessToken, revokeAuthSession, storeAuthTokens } from "./tokenStorage";

const AuthContext = createContext(null);

const TOKEN_KEY   = "mp_token";
const PARTNER_KEY = "mp_partner";
const DEFAULT_STOREFRONT_BRANDING = { storeName: "Haven", logoImage: "" };

export const AuthProvider = ({ children }) => {
  const [partner,         setPartner]         = useState(() => {
    try { return JSON.parse(localStorage.getItem(PARTNER_KEY)) || null; } catch { return null; }
  });
  const [token,           setToken]           = useState(() => getAccessToken() || null);
  const [loading,         setLoading]         = useState(true); // initial session restore
  const [authError,       setAuthError]       = useState(null);
  const [storefrontBranding, setStorefrontBranding] = useState(DEFAULT_STOREFRONT_BRANDING);

  const isAuthenticated = Boolean(token && partner);

  useEffect(() => {
    const updateToken = (event) => {
      if (event.detail?.accessToken) setToken(event.detail.accessToken);
    };
    const clearToken = () => setToken(null);
    window.addEventListener("auth:tokens-updated", updateToken);
    window.addEventListener("auth:tokens-cleared", clearToken);
    return () => {
      window.removeEventListener("auth:tokens-updated", updateToken);
      window.removeEventListener("auth:tokens-cleared", clearToken);
    };
  }, []);

  // ── Persist token ──────────────────────────────────────
  useEffect(() => {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      clearAuthTokens();
      localStorage.removeItem(PARTNER_KEY);
    }
  }, [token]);

  // ── Restore session on mount ───────────────────────────
  const refreshUser = useCallback(async () => {
    const storedToken = getAccessToken();
    if (!storedToken) { setLoading(false); return; }
    try {
      const res = await authApi.getProfile();
      if (res.data?.success && res.data?.partner) {
        setPartner(res.data.partner);
        localStorage.setItem(PARTNER_KEY, JSON.stringify(res.data.partner));
        setToken(storedToken);
      } else {
        // Token invalid
        setToken(null);
        setPartner(null);
      }
    } catch {
      setToken(null);
      setPartner(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { refreshUser(); }, [refreshUser]);

  const refreshStorefrontBranding = useCallback(async () => {
    try {
      const response = await api.get("/api/storefront-content");
      if (!response.data?.success || !response.data.content) {
        throw new Error(response.data?.message || "Platform branding could not be loaded.");
      }
      setStorefrontBranding({
        storeName: typeof response.data.content.storeName === "string" && response.data.content.storeName.trim()
          ? response.data.content.storeName.trim()
          : DEFAULT_STOREFRONT_BRANDING.storeName,
        logoImage: response.data.content.logoImage || "",
      });
    } catch (error) {
      console.error("Unable to load platform branding:", error);
    }
  }, []);

  useEffect(() => {
    refreshStorefrontBranding();
    window.addEventListener("focus", refreshStorefrontBranding);
    return () => {
      window.removeEventListener("focus", refreshStorefrontBranding);
    };
  }, [refreshStorefrontBranding]);

  useEffect(() => {
    document.title = `Marketing Partner Portal — ${storefrontBranding.storeName}`;
    const icons = document.querySelectorAll('link[rel="icon"]');
    if (!storefrontBranding.logoImage) {
      icons.forEach((icon) => icon.remove());
      return;
    }
    const icon = icons[0] || document.createElement("link");
    icon.rel = "icon";
    icon.href = storefrontBranding.logoImage;
    if (!icon.isConnected) document.head.appendChild(icon);
    icons.forEach((existingIcon) => {
      if (existingIcon !== icon) existingIcon.remove();
    });
  }, [storefrontBranding]);

  // ── Login ──────────────────────────────────────────────
  const login = async (email, password) => {
    setAuthError(null);
    try {
      const res = await authApi.login(email, password);
      if (res.data?.requiresTwoFactor) {
        return { success: false, requiresTwoFactor: true, challenge: res.data };
      }
      if (res.data?.success) {
        const newToken = storeAuthTokens(res.data);
        const profileResponse = await authApi.getProfile();
        const newPartner = profileResponse.data?.partner || res.data.account;
        localStorage.setItem(TOKEN_KEY, newToken);
        localStorage.setItem(PARTNER_KEY, JSON.stringify(newPartner));
        setToken(newToken);
        setPartner(newPartner);
        return { success: true };
      } else {
        const msg = res.data?.message || "Login failed.";
        setAuthError(msg);
        return { success: false, message: msg };
      }
    } catch (error) {
      const msg = getErrorMessage(error, "Login failed. Please try again.");
      setAuthError(msg);
      return { success: false, message: msg };
    }
  };

  const verifyTwoFactor = async (challengeId, otp) => {
    try {
      const response = await authApi.verifyTwoFactorCode(challengeId, otp);
      if (!response.data?.success || !(response.data.accessToken || response.data.token)) {
        return { success: false, message: response.data?.message || "Verification failed." };
      }
      const newToken = storeAuthTokens(response.data);
      const profileResponse = await authApi.getProfile();
      const newPartner = profileResponse.data?.partner || response.data.account;
      localStorage.setItem(TOKEN_KEY, newToken);
      localStorage.setItem(PARTNER_KEY, JSON.stringify(newPartner));
      setToken(newToken);
      setPartner(newPartner);
      return { success: true };
    } catch (error) {
      return { success: false, message: getErrorMessage(error, "Verification failed. Please try again.") };
    }
  };

  // ── Logout ─────────────────────────────────────────────
  const logout = async () => {
    await revokeAuthSession(import.meta.env.VITE_BACKEND_URL);
    setToken(null);
    setPartner(null);
    clearAuthTokens();
    localStorage.removeItem(PARTNER_KEY);
  };

  const value = {
    partner,
    token,
    loading,
    isAuthenticated,
    authError,
    login,
    verifyTwoFactor,
    logout,
    refreshUser,
    storefrontBranding,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
};
