import axios from "axios";
import { clearResponseCache, installResponseCache } from "./responseCache";
import { signRequestWithLegacyHmac } from "../utils/hmac";
import {
  clearAuthTokens,
  getAccessToken,
  getRefreshTokenExpiresAt,
  ACCESS_TOKEN_KEY,
  REFRESH_EXPIRY_KEY,
  storeAuthTokens,
} from "../auth/tokenStorage";

const backendUrl = String(import.meta.env.VITE_BACKEND_URL || "").replace(/\/+$/, "");
const installedClients = new WeakSet();
let refreshPromise = null;
let expiryTimer = null;
let redirecting = false;
let loginPath = "/login";

const MAX_TIMEOUT = 2147483647;
const REFRESH_BEFORE_ACCESS_EXPIRY_MS = 30000;

const redirectToLogin = () => {
  if (redirecting) return;
  redirecting = true;
  clearAuthTokens();
  window.location.replace(loginPath);
};

const readHeader = (headers, name) =>
  headers?.get?.(name) || headers?.[name] || headers?.[name.toLowerCase()] || "";

const getRequestAccessToken = (headers) => {
  const tokenHeader = readHeader(headers, "token");
  const authorization = readHeader(headers, "Authorization");
  return tokenHeader || authorization.replace(/^Bearer\s+/i, "") || getAccessToken();
};

const getAccessTokenExpiresAt = (token) => {
  try {
    const encodedPayload = String(token || "").split(".")[1];
    if (!encodedPayload) return 0;
    const base64 = encodedPayload.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")));
    const expiresAt = Number(payload?.exp) * 1000;
    return expiresAt > 0 ? expiresAt : 0;
  } catch {
    return 0;
  }
};

const refreshAccessToken = (staleAccessToken = getAccessToken()) => {
  if (!refreshPromise) {
    const rotate = async () => {
      const currentAccessToken = getAccessToken();
      if (currentAccessToken && currentAccessToken !== staleAccessToken) return currentAccessToken;

      const refreshResponse = await axios.post(
        `${backendUrl}/api/auth/refresh`,
        { portal: "MARKETING_PARTNER" },
        { withCredentials: true }
      );
      const accessToken = storeAuthTokens(refreshResponse.data);
      if (!accessToken || !refreshResponse.data?.refreshTokenExpiresAt) {
        throw new Error("Refresh response did not include a complete token pair.");
      }
      return accessToken;
    };

    const refreshOperation = typeof navigator !== "undefined" && navigator.locks?.request
      ? navigator.locks.request("clothes-store-auth-refresh-marketing", rotate)
      : rotate();

    refreshPromise = refreshOperation
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
};

const scheduleSessionExpiry = () => {
  window.clearTimeout(expiryTimer);
  const accessToken = getAccessToken();
  if (!accessToken) return;

  const now = Date.now();
  const refreshExpiresAt = getRefreshTokenExpiresAt();
  if (refreshExpiresAt > 0 && refreshExpiresAt <= now) {
    redirectToLogin();
    return;
  }

  const accessExpiresAt = getAccessTokenExpiresAt(accessToken);
  if (!accessExpiresAt) {
    refreshAccessToken(accessToken).catch(redirectToLogin);
    return;
  }

  const remaining = accessExpiresAt - now - REFRESH_BEFORE_ACCESS_EXPIRY_MS;
  if (remaining <= 0) {
    refreshAccessToken(accessToken).catch(redirectToLogin);
    return;
  }

  expiryTimer = window.setTimeout(
    () => refreshAccessToken(accessToken).catch(redirectToLogin),
    Math.min(remaining, MAX_TIMEOUT)
  );
};

export const installAuthInterceptor = (client = axios, redirectPath = "/login") => {
  if (installedClients.has(client)) return;
  installedClients.add(client);
  loginPath = redirectPath;
  installResponseCache(client, getAccessToken);

  client.interceptors.request.use(async (config) => {
    config.withCredentials = true;
    const accessToken = getAccessToken();
    if (accessToken) {
      config.headers = config.headers || {};
      config.headers.Authorization = `Bearer ${accessToken}`;
      config.headers.token = accessToken;
    }

    await signRequestWithLegacyHmac(config);

    return config;
  });

  client.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = error.config;
      const errorCode = error.response?.data?.code;
      if (typeof errorCode === "string" && errorCode.startsWith("HMAC_")) {
        return Promise.reject(error);
      }
      const isAuthRequest = /\/api\/auth\/(login|refresh|2fa\/)/.test(originalRequest?.url || "");
      const headers = originalRequest?.headers;
      const hasAccessToken = Boolean(
        headers?.get?.("token") ||
        headers?.get?.("Authorization") ||
        headers?.token ||
        headers?.Token ||
        headers?.Authorization ||
        headers?.authorization
      );
      if (error.response?.status !== 401 || isAuthRequest || !hasAccessToken || originalRequest?._authRetry) {
        return Promise.reject(error);
      }

      originalRequest._authRetry = true;
      try {
        const accessToken = await refreshAccessToken(getRequestAccessToken(headers));
        originalRequest.headers = originalRequest.headers || {};
        originalRequest.headers.Authorization = `Bearer ${accessToken}`;
        originalRequest.headers.token = accessToken;
        return client(originalRequest);
      } catch (refreshError) {
        redirectToLogin();
        return Promise.reject(refreshError);
      }
    }
  );

  window.addEventListener("auth:tokens-updated", () => {
    clearResponseCache();
    scheduleSessionExpiry();
  });
  window.addEventListener("auth:tokens-cleared", () => {
    clearResponseCache();
    window.clearTimeout(expiryTimer);
  });
  window.addEventListener("storage", (event) => {
    if (event.key === ACCESS_TOKEN_KEY) {
      if (event.newValue) {
        window.dispatchEvent(new CustomEvent("auth:tokens-updated", { detail: { accessToken: event.newValue } }));
      } else if (event.oldValue) {
        redirectToLogin();
      }
    } else if (event.key === REFRESH_EXPIRY_KEY) {
      scheduleSessionExpiry();
    }
  });
  window.addEventListener("focus", scheduleSessionExpiry);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) scheduleSessionExpiry();
  });
  scheduleSessionExpiry();
};
