import crypto from "node:crypto";

const ENVELOPE_PREFIX = "pii:v1";
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

const fail = (message, code) => Object.assign(new Error(message), { code });

const decodeKey = (value, name) => {
  if (typeof value !== "string" || !value.trim()) {
    throw fail(`${name} is not configured.`, "PII_ENCRYPTION_KEY_MISSING");
  }
  const normalized = value.trim();
  let key;
  if (/^[0-9a-f]{64}$/i.test(normalized)) {
    key = Buffer.from(normalized, "hex");
  } else if (/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    key = Buffer.from(normalized, "base64");
    if (key.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) {
      throw fail(`${name} must be valid hexadecimal or base64.`, "PII_ENCRYPTION_KEY_INVALID");
    }
  } else {
    throw fail(`${name} must be valid hexadecimal or base64.`, "PII_ENCRYPTION_KEY_INVALID");
  }
  if (key.length !== AES_KEY_BYTES) {
    throw fail(`${name} must encode exactly 32 bytes.`, "PII_ENCRYPTION_KEY_INVALID");
  }
  return key;
};

const loadKeyring = (env) => {
  let configured;
  try {
    configured = JSON.parse(String(env.PII_ENCRYPTION_KEYS || ""));
  } catch {
    throw fail("PII_ENCRYPTION_KEYS must be a JSON key ring.", "PII_ENCRYPTION_KEY_INVALID");
  }

  if (!configured || typeof configured !== "object" || Array.isArray(configured)) {
    throw fail("PII_ENCRYPTION_KEYS must be a JSON key ring.", "PII_ENCRYPTION_KEY_INVALID");
  }

  const entries = Object.entries(configured);
  if (entries.some(([id]) => !/^[A-Za-z0-9._-]{1,64}$/.test(id))) {
    throw fail("PII encryption key IDs must be 1-64 safe characters.", "PII_ENCRYPTION_KEY_INVALID");
  }
  const keys = new Map(entries.map(([id, value]) => [id, decodeKey(value, `PII key "${id}"`)]));
  const activeKeyId = String(env.PII_ENCRYPTION_ACTIVE_KEY_ID || "").trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(activeKeyId) || !keys.has(activeKeyId)) {
    throw fail("The active PII encryption key is unavailable.", "PII_ENCRYPTION_KEY_INVALID");
  }

  return {
    keys,
    activeKeyId,
    blindIndexKey: decodeKey(env.PII_BLIND_INDEX_KEY, "PII_BLIND_INDEX_KEY"),
  };
};

export const validatePiiEncryptionConfig = (env = process.env) => {
  loadKeyring(env);
  return true;
};

const contextBytes = (context) => {
  const normalized = String(context || "").trim();
  if (!normalized || normalized.length > 256) {
    throw fail("A valid PII encryption context is required.", "PII_ENCRYPTION_CONTEXT_INVALID");
  }
  return Buffer.from(`pii-field:v1:${normalized}`, "utf8");
};

const encodeBase64Url = (value) => value.toString("base64url");
const decodeBase64Url = (value) => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]*$/.test(value)) return null;
  if (value === "") return Buffer.alloc(0);
  const decoded = Buffer.from(value, "base64url");
  return decoded.toString("base64url") === value ? decoded : null;
};

export const isPiiCiphertext = (value) =>
  typeof value === "string" && value.startsWith(`${ENVELOPE_PREFIX}:`);

export const encryptPii = (value, { context, env = process.env } = {}) => {
  if (value === null || value === undefined) return value;
  if (isPiiCiphertext(value)) {
    throw fail("PII ciphertext cannot be encrypted as plaintext.", "PII_ENCRYPTION_VALUE_INVALID");
  }
  if (typeof value !== "string") {
    throw fail("PII values must be strings.", "PII_ENCRYPTION_VALUE_INVALID");
  }
  if (Buffer.from(value, "utf8").toString("utf8") !== value) {
    throw fail("PII value is not valid UTF-8 text.", "PII_ENCRYPTION_VALUE_INVALID");
  }

  const { keys, activeKeyId } = loadKeyring(env);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", keys.get(activeKeyId), iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  cipher.setAAD(contextBytes(context));
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(value, "utf8")),
    cipher.final(),
  ]);
  return [
    ENVELOPE_PREFIX,
    activeKeyId,
    encodeBase64Url(iv),
    encodeBase64Url(cipher.getAuthTag()),
    encodeBase64Url(encrypted),
  ].join(":");
};

export const decryptPii = (value, { context, env = process.env } = {}) => {
  if (value === null || value === undefined || !isPiiCiphertext(value)) return value;
  const [, version, keyId, encodedIv, encodedTag, encodedCiphertext, extra] = value.split(":");
  if (version !== "v1" || extra !== undefined) {
    throw fail("Stored PII ciphertext has an unsupported format.", "PII_CIPHERTEXT_INVALID");
  }

  const iv = decodeBase64Url(encodedIv);
  const tag = decodeBase64Url(encodedTag);
  const ciphertext = decodeBase64Url(encodedCiphertext);
  if (
    !iv || iv.length !== GCM_IV_BYTES ||
    !tag || tag.length !== GCM_TAG_BYTES ||
    !ciphertext
  ) {
    throw fail("Stored PII ciphertext is malformed.", "PII_CIPHERTEXT_INVALID");
  }

  const { keys } = loadKeyring(env);
  const key = keys.get(keyId);
  if (!key) throw fail("The PII decryption key is unavailable.", "PII_DECRYPTION_KEY_MISSING");

  let plaintext;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: GCM_TAG_BYTES,
    });
    decipher.setAAD(contextBytes(context));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
  } catch {
    throw fail("Stored PII ciphertext failed authentication.", "PII_CIPHERTEXT_AUTH_FAILED");
  }
  const decoded = plaintext.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(plaintext)) {
    throw fail("Stored PII ciphertext is not valid UTF-8 text.", "PII_CIPHERTEXT_INVALID");
  }
  return decoded;
};

export const createPiiBlindIndex = (
  value,
  { context, env = process.env, normalize = (input) => input.trim().toLowerCase() } = {},
) => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") {
    throw fail("PII blind-index values must be strings.", "PII_ENCRYPTION_VALUE_INVALID");
  }
  const { blindIndexKey } = loadKeyring(env);
  const contextValue = contextBytes(context);
  const normalizedValue = String(normalize(value));
  return crypto.createHmac("sha256", blindIndexKey)
    .update(contextValue)
    .update(Buffer.from([0]))
    .update(normalizedValue, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("base64url");
};
