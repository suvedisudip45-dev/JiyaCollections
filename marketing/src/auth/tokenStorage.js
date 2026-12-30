import axios from "axios";

export const ACCESS_TOKEN_KEY = "mp_token";
export const REFRESH_EXPIRY_KEY = `${ACCESS_TOKEN_KEY}_refresh_expires_at`;

let accessTokenInMemory = "";
if (typeof localStorage !== "undefined") localStorage.removeItem(ACCESS_TOKEN_KEY);

export const getAccessToken = () => accessTokenInMemory;
export const getRefreshTokenExpiresAt = () => Number(localStorage.getItem(REFRESH_EXPIRY_KEY)) || 0;

export const storeAuthTokens = (data = {}) => {
  const accessToken = data.accessToken || data.token || "";
  accessTokenInMemory = accessToken;
  localStorage.removeItem(ACCESS_TOKEN_KEY);
  const refreshTokenExpiresAt = Number(data.refreshTokenExpiresAt);
  if (refreshTokenExpiresAt > 0) {
    localStorage.setItem(REFRESH_EXPIRY_KEY, String(refreshTokenExpiresAt));
  }
  window.dispatchEvent(new CustomEvent("auth:tokens-updated", { detail: { accessToken } }));
  return accessToken;
};

export const clearAuthTokens = () => {
  accessTokenInMemory = "";
  localStorage.removeItem(ACCESS_TOKEN_KEY);
  localStorage.removeItem(REFRESH_EXPIRY_KEY);
  window.dispatchEvent(new Event("auth:tokens-cleared"));
};

export const revokeAuthSession = async (backendUrl) => {
  const accessToken = getAccessToken();
  try {
    if (accessToken) {
      await axios.post(`${backendUrl}/api/auth/logout`, {}, {
        withCredentials: true,
        headers: { Authorization: `Bearer ${accessToken}`, token: accessToken },
      });
    }
  } finally {
    clearAuthTokens();
  }
};
