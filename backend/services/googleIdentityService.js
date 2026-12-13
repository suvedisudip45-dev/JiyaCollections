import { OAuth2Client } from "google-auth-library";

const googleClients = new Map();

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
  };
};
