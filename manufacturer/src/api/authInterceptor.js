import axios from "axios";
import { clearResponseCache, installResponseCache } from "./responseCache";
import {
  clearAuthTokens,
  getAccessToken,
  getActiveWorkspace,
  getRefreshTokenExpiresAt,
  REFRESH_EXPIRY_KEY,
  storeAuthTokens,
} from "../auth/tokenStorage";

const backendUrl = String(import.meta.env.VITE_BACKEND_URL || "").replace(/\/+$/, "");
let installed = false;
let refreshPromise = null;
let sessionRestorePromise = null;
let expiryTimer = null;
let redirecting = false;
let loginPath = "/";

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

const isTransientDriverRefreshFailure = (error) => (
  getActiveWorkspace() === "DRIVER" &&
  (!error?.response || error.response.status >= 500 || error.response.status === 429)
);

const handleScheduledRefreshFailure = (error) => {
  if (isTransientDriverRefreshFailure(error)) {
    console.warn("Driver session refresh is temporarily unavailable; local driver data remains read-only.");
    return;
  }
  redirectToLogin();
};

const getRequestAccessToken = (headers) => {
  const tokenHeader = readHeader(headers, "token");
  const authorization = readHeader(headers, "Authorization");
  return tokenHeader || authorization.replace(/^Bearer\s+/i, "") || getAccessToken();
};

const refreshAccessToken = (staleAccessToken = getAccessToken()) => {
  if (!refreshPromise) {
    const rotate = async () => {
      const currentAccessToken = getAccessToken();
      if (currentAccessToken && currentAccessToken !== staleAccessToken) return currentAccessToken;

      const refreshResponse = await axios.post(
        `${backendUrl}/api/auth/refresh`,
        { portal: getActiveWorkspace() },
        { withCredentials: true }
      );
      const accessToken = storeAuthTokens(refreshResponse.data);
      if (!accessToken || !refreshResponse.data?.refreshTokenExpiresAt) {
        throw new Error("Refresh response did not include a complete token pair.");
      }
      return accessToken;
    };

    const refreshOperation = typeof navigator !== "undefined" && navigator.locks?.request
      ? navigator.locks.request("clothes-store-auth-refresh-manufacturer", rotate)
      : rotate();

    refreshPromise = refreshOperation
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
};

const ensureSessionRestored = () => {
  const currentAccessToken = getAccessToken();
  if (currentAccessToken) return Promise.resolve(currentAccessToken);

  const refreshExpiresAt = getRefreshTokenExpiresAt();
  if (!refreshExpiresAt) return Promise.resolve("");
  if (refreshExpiresAt <= Date.now()) {
    clearAuthTokens();
    return Promise.resolve("");
  }

  if (!sessionRestorePromise) {
    sessionRestorePromise = refreshAccessToken()
      .catch((error) => {
        if ([400, 401, 403].includes(error.response?.status)) clearAuthTokens();
        window.dispatchEvent(new Event("auth:session-restore-failed"));
        return "";
      })
      .finally(() => {
        sessionRestorePromise = null;
      });
  }
  return sessionRestorePromise;
};

const scheduleSessionExpiry = () => {
  window.clearTimeout(expiryTimer);
  const accessToken = getAccessToken();
  const now = Date.now();
  const refreshExpiresAt = getRefreshTokenExpiresAt();
  if (!accessToken) {
    if (refreshExpiresAt > now) void ensureSessionRestored();
    else if (refreshExpiresAt) clearAuthTokens();
    return;
  }
  if (refreshExpiresAt > 0 && refreshExpiresAt <= now) {
    if (getActiveWorkspace() === "DRIVER" && !navigator.onLine) {
      console.warn("Driver refresh session expired while offline; cached driver data remains read-only.");
      return;
    }
    redirectToLogin();
    return;
  }

  const accessExpiresAt = getAccessTokenExpiresAt(accessToken);
  if (!accessExpiresAt) {
    refreshAccessToken(accessToken).catch(handleScheduledRefreshFailure);
    return;
  }

  const remaining = accessExpiresAt - now - REFRESH_BEFORE_ACCESS_EXPIRY_MS;
  if (remaining <= 0) {
    if (getActiveWorkspace() === "DRIVER" && !navigator.onLine) {
      console.warn("Driver refresh session expired while offline; cached driver data remains read-only.");
      return;
    }
    refreshAccessToken(accessToken).catch(handleScheduledRefreshFailure);
    return;
  }

  expiryTimer = window.setTimeout(
    () => refreshAccessToken(accessToken).catch(handleScheduledRefreshFailure),
    Math.min(remaining, MAX_TIMEOUT)
  );
};

export const installAuthInterceptor = (redirectPath = "/") => {
  if (installed) return;
  installed = true;
  loginPath = redirectPath;
  installResponseCache(axios, getAccessToken, getActiveWorkspace);

  axios.interceptors.request.use(async (config) => {
    config.withCredentials = true;
    const requestUrl = config.url || "";
    if (!/\/api\/auth\/(login|refresh|2fa\/)/.test(requestUrl) &&
      !getAccessToken() &&
      getRefreshTokenExpiresAt() > Date.now()) {
      await ensureSessionRestored();
    }
    const accessToken = getAccessToken();
    if (accessToken) {
      config.headers = config.headers || {};
      config.headers.Authorization = `Bearer ${accessToken}`;
      config.headers.token = accessToken;
    }

    return config;
  });

  axios.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = error.config;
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
        return axios(originalRequest);
      } catch (refreshError) {
        if (isTransientDriverRefreshFailure(refreshError)) {
          return Promise.reject(refreshError);
        }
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
    if (event.key === REFRESH_EXPIRY_KEY) {
      if (!event.newValue && event.oldValue) {
        redirectToLogin();
        return;
      }
      if (getAccessToken()) scheduleSessionExpiry();
    }
  });
  window.addEventListener("focus", scheduleSessionExpiry);
  window.addEventListener("online", scheduleSessionExpiry);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) scheduleSessionExpiry();
  });
  scheduleSessionExpiry();
};
