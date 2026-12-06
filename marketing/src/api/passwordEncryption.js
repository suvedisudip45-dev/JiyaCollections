import { signRequestWithLegacyHmac } from "../utils/hmac";

const isLoopback = (hostname) =>
  hostname === "localhost" ||
  hostname === "127.0.0.1" ||
  hostname === "[::1]";

const assertSecureOrigins = (backendUrl) => {
  const backend = new URL(backendUrl, window.location.origin);
  const isLocalDevelopment = isLoopback(window.location.hostname) && isLoopback(backend.hostname);
  if (
    !isLocalDevelopment &&
    (window.location.protocol !== "https:" || backend.protocol !== "https:")
  ) {
    throw new Error("Password operations require HTTPS.");
  }
  return backend;
};

const toBase64 = (bytes) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

export const encryptPassword = async (password, purpose, backendUrl) => {
  if (typeof password !== "string" || !password || !purpose || !backendUrl) {
    throw new Error("Password encryption could not be initialized.");
  }

  const backend = assertSecureOrigins(backendUrl);
  const signedRequest = await signRequestWithLegacyHmac({
    method: "GET",
    url: "/api/auth/password-encryption-key",
    baseURL: backend.origin,
  });
  const keyResponse = await fetch(new URL("/api/auth/password-encryption-key", backend), {
    headers: { "Request-Signature": signedRequest.headers["Request-Signature"] },
    cache: "no-store",
    credentials: "omit",
  });
  const keyPayload = await keyResponse.json().catch(() => null);
  if (!keyResponse.ok || !keyPayload?.success || keyPayload.version !== 1 || !keyPayload.publicKey || !keyPayload.keyId) {
    throw new Error(keyPayload?.message || "Password encryption is temporarily unavailable.");
  }

  const rsaKey = await window.crypto.subtle.importKey(
    "jwk",
    keyPayload.publicKey,
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  );
  const aesKeyBytes = window.crypto.getRandomValues(new Uint8Array(32));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`password-envelope:v1:${purpose}:${keyPayload.keyId}`);
  const aesKey = await window.crypto.subtle.importKey(
    "raw",
    aesKeyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );

  try {
    const [ciphertext, encryptedKey] = await Promise.all([
      window.crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
        aesKey,
        new TextEncoder().encode(password),
      ),
      window.crypto.subtle.encrypt({ name: "RSA-OAEP" }, rsaKey, aesKeyBytes),
    ]);

    return {
      version: 1,
      keyId: keyPayload.keyId,
      purpose,
      encryptedKey: toBase64(new Uint8Array(encryptedKey)),
      iv: toBase64(iv),
      ciphertext: toBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    aesKeyBytes.fill(0);
  }
};

export const getPasswordPolicyError = (password) => {
  if (password.length < 8) return "Password must be at least 8 characters long.";
  if (new TextEncoder().encode(password).length > 72) return "Password must be no more than 72 UTF-8 bytes.";
  if (!/[A-Z]/.test(password)) return "Password must contain an uppercase letter.";
  if (!/[a-z]/.test(password)) return "Password must contain a lowercase letter.";
  if (!/[0-9]/.test(password)) return "Password must contain a number.";
  if (!/[^A-Za-z0-9]/.test(password)) return "Password must contain a special character.";
  return null;
};

