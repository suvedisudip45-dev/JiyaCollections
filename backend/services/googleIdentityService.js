import { OAuth2Client } from "google-auth-library";
import { normalizeGender } from "../utils/socialCustomerProfile.js";

const googleClients = new Map();
const GOOGLE_PROFILE_REQUEST_TIMEOUT_MS = 8000;

const getGoogleClient = (clientId) => {
  if (!googleClients.has(clientId)) {
    googleClients.set(clientId, new OAuth2Client(clientId));
  }
  return googleClients.get(clientId);
};

export const verifyGoogleIdToken = async (
  idToken,
  {
    clientId = process.env.GOOGLE_CLIENT_ID,
    oauthClient = null,
  } = {},
) => {
  if (!clientId) {
    const error = new Error("Google sign-in is not configured.");
    error.statusCode = 503;
    error.code = "GOOGLE_AUTH_NOT_CONFIGURED";
    throw error;
  }
  if (typeof idToken !== "string" || !idToken || idToken.length > 8192) {
    const error = new Error("A valid Google credential is required.");
    error.statusCode = 400;
    error.code = "GOOGLE_CREDENTIAL_REQUIRED";
    throw error;
  }

  let claims;
  try {
    const ticket = await (oauthClient || getGoogleClient(clientId)).verifyIdToken({
      idToken,
      audience: clientId,
    });
    claims = ticket.getPayload() || {};
  } catch (verificationError) {
    const isProviderUnavailable = (
      verificationError?.response?.status === 429 ||
      verificationError?.response?.status >= 500 ||
      ["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN"].includes(verificationError?.code)
    );
    const error = new Error(isProviderUnavailable
      ? "Google sign-in verification is temporarily unavailable."
      : "The Google credential is invalid or expired.");
    error.statusCode = isProviderUnavailable ? 503 : 401;
    error.code = isProviderUnavailable
      ? "GOOGLE_IDENTITY_PROVIDER_UNAVAILABLE"
      : "GOOGLE_CREDENTIAL_INVALID";
    throw error;
  }

  const issuer = String(claims.iss || "");
  const verifiedEmail = claims.email_verified === true || claims.email_verified === "true";
  if (
    claims.aud !== clientId ||
    !["accounts.google.com", "https://accounts.google.com"].includes(issuer) ||
    !verifiedEmail ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    typeof claims.email !== "string" ||
    !claims.email
  ) {
    const error = new Error("The Google account could not be verified.");
    error.statusCode = 401;
    error.code = "GOOGLE_CREDENTIAL_INVALID";
    throw error;
  }

  return {
    email: claims.email.trim().toLowerCase(),
    name: String(claims.name || "").trim(),
    firstName: String(claims.given_name || "").trim(),
    lastName: String(claims.family_name || "").trim(),
    subject: claims.sub,
  };
};

export const exchangeGoogleAuthorizationCode = async (
  code,
  {
    clientId = process.env.GOOGLE_CLIENT_ID,
    clientSecret = process.env.GOOGLE_CLIENT_SECRET,
    redirectUri,
    oauthClient = null,
  } = {},
) => {
  if (!clientId || !clientSecret) {
    const error = new Error("Google sign-in is not configured.");
    error.statusCode = 503;
    error.code = "GOOGLE_AUTH_NOT_CONFIGURED";
    throw error;
  }
  if (typeof code !== "string" || !code.trim() || code.length > 4096) {
    const error = new Error("A valid Google authorization code is required.");
    error.statusCode = 400;
    error.code = "GOOGLE_AUTH_CODE_REQUIRED";
    throw error;
  }
  let redirect;
  try {
    redirect = new URL(redirectUri);
  } catch {
    const error = new Error("A valid Google authorization origin is required.");
    error.statusCode = 400;
    error.code = "GOOGLE_REDIRECT_ORIGIN_INVALID";
    throw error;
  }
  if (
    !["http:", "https:"].includes(redirect.protocol) ||
    redirect.username ||
    redirect.password ||
    redirect.pathname !== "/" ||
    redirect.search ||
    redirect.hash
  ) {
    const error = new Error("A valid Google authorization origin is required.");
    error.statusCode = 400;
    error.code = "GOOGLE_REDIRECT_ORIGIN_INVALID";
    throw error;
  }

  const client = oauthClient || new OAuth2Client(clientId, clientSecret, redirect.origin);
  let tokens;
  try {
    const tokenResponse = await client.getToken({
      code: code.trim(),
      redirect_uri: redirect.origin,
    });
    tokens = tokenResponse.tokens || tokenResponse;
  } catch (exchangeError) {
    const isProviderUnavailable = (
      exchangeError?.response?.status === 429 ||
      exchangeError?.response?.status >= 500 ||
      ["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN"].includes(exchangeError?.code)
    );
    const error = new Error(isProviderUnavailable
      ? "Google sign-in verification is temporarily unavailable."
      : "The Google authorization could not be verified. Please try again.");
    error.statusCode = isProviderUnavailable ? 503 : 401;
    error.code = isProviderUnavailable
      ? "GOOGLE_IDENTITY_PROVIDER_UNAVAILABLE"
      : "GOOGLE_AUTH_CODE_INVALID";
    throw error;
  }

  if (typeof tokens?.id_token !== "string" || typeof tokens?.access_token !== "string") {
    const error = new Error("Google did not return the required sign-in tokens.");
    error.statusCode = 401;
    error.code = "GOOGLE_AUTH_RESPONSE_INVALID";
    throw error;
  }

  const identity = await verifyGoogleIdToken(tokens.id_token, {
    clientId,
    oauthClient: client,
  });
  return {
    identity,
    idToken: tokens.id_token,
    accessToken: tokens.access_token,
  };
};

const createGoogleProfileError = (message, code, statusCode) =>
  Object.assign(new Error(message), { code, statusCode });

const fetchGoogleJson = async (url, accessToken, fetchImpl) => {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(GOOGLE_PROFILE_REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw createGoogleProfileError(
      "Google profile information is temporarily unavailable.",
      "GOOGLE_PROFILE_PROVIDER_UNAVAILABLE",
      503,
    );
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) {
      throw createGoogleProfileError(
        "Google profile access has expired. Please try again.",
        "GOOGLE_PROFILE_ACCESS_TOKEN_INVALID",
        401,
      );
    }
    if (response.status === 403) {
      throw createGoogleProfileError(
        "Google profile permissions were not granted. Please enter the details manually.",
        "GOOGLE_PROFILE_ACCESS_DENIED",
        403,
      );
    }
    throw createGoogleProfileError(
      "Google profile information is temporarily unavailable.",
      "GOOGLE_PROFILE_PROVIDER_UNAVAILABLE",
      503,
    );
  }
  if (!payload || typeof payload !== "object") {
    throw createGoogleProfileError(
      "Google returned an invalid profile response.",
      "GOOGLE_PROFILE_RESPONSE_INVALID",
      502,
    );
  }
  return payload;
};

export const fetchGoogleProfileDetails = async ({
  accessToken,
  identity,
  fetchImpl = globalThis.fetch,
} = {}) => {
  if (
    typeof accessToken !== "string" ||
    !accessToken.trim() ||
    accessToken.length > 8192
  ) {
    throw createGoogleProfileError(
      "Google profile access is required.",
      "GOOGLE_PROFILE_ACCESS_TOKEN_REQUIRED",
      400,
    );
  }
  if (!identity?.subject || !identity?.email) {
    throw createGoogleProfileError(
      "A verified Google identity is required.",
      "GOOGLE_CREDENTIAL_INVALID",
      401,
    );
  }
  if (typeof fetchImpl !== "function") {
    throw createGoogleProfileError(
      "Google profile information is temporarily unavailable.",
      "GOOGLE_PROFILE_PROVIDER_UNAVAILABLE",
      503,
    );
  }

  const accessTokenValue = accessToken.trim();
  const userInfo = await fetchGoogleJson(
    "https://openidconnect.googleapis.com/v1/userinfo",
    accessTokenValue,
    fetchImpl,
  );
  if (userInfo.sub !== identity.subject) {
    throw createGoogleProfileError(
      "Google profile access does not match the signed-in account.",
      "GOOGLE_PROFILE_IDENTITY_MISMATCH",
      401,
    );
  }

  const profileUrl = new URL("https://people.googleapis.com/v1/people/me");
  profileUrl.searchParams.set("personFields", "phoneNumbers,genders");
  profileUrl.searchParams.set("sources", "READ_SOURCE_TYPE_PROFILE");
  const googleProfile = await fetchGoogleJson(profileUrl, accessTokenValue, fetchImpl);
  const phoneNumbers = Array.isArray(googleProfile.phoneNumbers)
    ? googleProfile.phoneNumbers
    : [];
  const phone = phoneNumbers.find((entry) => entry?.metadata?.primary && entry.value)?.value
    || phoneNumbers.find((entry) => entry?.value)?.value
    || null;
  const genders = Array.isArray(googleProfile.genders) ? googleProfile.genders : [];
  const googleGender = genders.find((entry) => entry?.metadata?.primary && entry.value)?.value
    || genders.find((entry) => entry?.value)?.value
    || "";
  const normalizedGender = normalizeGender(googleGender);

  return {
    phone: typeof phone === "string" ? phone.trim() : null,
    gender: normalizedGender === "PREFER_NOT_TO_SAY" ? null : normalizedGender,
  };
};
