import crypto from "node:crypto";
import fs from "node:fs";

const ENVELOPE_VERSION = 1;
const AES_KEY_BYTES = 32;
const AES_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MIN_RSA_MODULUS_BITS = 3072;

export const PASSWORD_ENVELOPE_PURPOSES = new Set([
  "AUTH_LOGIN",
  "PASSWORD_CHANGE_CURRENT",
  "PASSWORD_CHANGE_NEW",
  "PASSWORD_RESET_NEW",
  "PASSWORD_RESET_CONFIRM",
  "PARTNER_SIGNUP",
  "MANUFACTURER_SIGNUP",
  "DISTRIBUTOR_SIGNUP",
  "ADMIN_MANUFACTURER_CREATE",
  "ADMIN_USER_CREATE",
]);

const createError = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });

const readKeyPair = (env) => {
  const privateKeyFile = String(env.PASSWORD_ENCRYPTION_PRIVATE_KEY_FILE || "").trim();
  let rawPrivateKey;
  try {
    rawPrivateKey = privateKeyFile
      ? fs.readFileSync(privateKeyFile, "utf8")
      : String(env.PASSWORD_ENCRYPTION_PRIVATE_KEY || "");
  } catch {
    throw createError(
      "Password encryption key file is unavailable.",
      "PASSWORD_ENCRYPTION_KEY_FILE_UNAVAILABLE",
      503,
    );
  }
  rawPrivateKey = rawPrivateKey.replace(/\\n/g, "\n");

  if (!rawPrivateKey) {
    throw createError(
      "Password encryption is not configured.",
      "PASSWORD_ENCRYPTION_KEY_MISSING",
      503,
    );
  }

  try {
    const privateKey = crypto.createPrivateKey(rawPrivateKey);
    const publicKey = crypto.createPublicKey(privateKey);
    const modulusLength = publicKey.asymmetricKeyDetails?.modulusLength || 0;
    if (publicKey.asymmetricKeyType !== "rsa" || modulusLength < MIN_RSA_MODULUS_BITS) {
      throw new Error("Unsupported encryption key.");
    }

    const publicDer = publicKey.export({ type: "spki", format: "der" });
    const keyId = crypto.createHash("sha256").update(publicDer).digest("hex");
    return { privateKey, publicKey, keyId };
  } catch {
    throw createError(
      "Password encryption key is invalid.",
      "PASSWORD_ENCRYPTION_KEY_INVALID",
      503,
    );
  }
};

const decodeBase64 = (value, { minBytes = 1, maxBytes = 8192 } = {}) => {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
  const decoded = Buffer.from(value, "base64");
  if (
    decoded.length < minBytes ||
    decoded.length > maxBytes ||
    decoded.toString("base64") !== value
  ) return null;
  return decoded;
};

const envelopeAad = (purpose, keyId) =>
  Buffer.from(`password-envelope:v${ENVELOPE_VERSION}:${purpose}:${keyId}`, "utf8");

const invalidEnvelope = () =>
  createError("Encrypted credentials are invalid.", "INVALID_PASSWORD_ENVELOPE", 400);

export const getPasswordEncryptionKey = ({ env = process.env } = {}) => {
  const { publicKey, keyId } = readKeyPair(env);
  return {
    version: ENVELOPE_VERSION,
    algorithm: "RSA-OAEP-256+A256GCM",
    keyId,
    publicKey: {
      ...publicKey.export({ format: "jwk" }),
      alg: "RSA-OAEP-256",
      ext: true,
      key_ops: ["encrypt"],
    },
  };
};

export const decryptPasswordEnvelope = (
  envelope,
  { expectedPurpose, env = process.env } = {},
) => {
  const { privateKey, keyId } = readKeyPair(env);
  if (
    !envelope ||
    typeof envelope !== "object" ||
    envelope.version !== ENVELOPE_VERSION ||
    !PASSWORD_ENVELOPE_PURPOSES.has(envelope.purpose) ||
    (expectedPurpose && envelope.purpose !== expectedPurpose) ||
    envelope.keyId !== keyId
  ) {
    throw invalidEnvelope();
  }

  const encryptedKey = decodeBase64(envelope.encryptedKey, { maxBytes: 1024 });
  const iv = decodeBase64(envelope.iv, { minBytes: AES_IV_BYTES, maxBytes: AES_IV_BYTES });
  const ciphertext = decodeBase64(envelope.ciphertext, { minBytes: GCM_TAG_BYTES, maxBytes: 2048 });
  if (!encryptedKey || !iv || !ciphertext) throw invalidEnvelope();

  try {
    const key = crypto.privateDecrypt({
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    }, encryptedKey);
    if (key.length !== AES_KEY_BYTES) throw invalidEnvelope();

    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_TAG_BYTES });
    decipher.setAAD(envelopeAad(envelope.purpose, keyId));
    decipher.setAuthTag(ciphertext.subarray(-GCM_TAG_BYTES));
    const plaintextBytes = Buffer.concat([
      decipher.update(ciphertext.subarray(0, -GCM_TAG_BYTES)),
      decipher.final(),
    ]);
    const plaintext = plaintextBytes.toString("utf8");
    if (
      !plaintext ||
      plaintextBytes.length > 1024 ||
      !Buffer.from(plaintext, "utf8").equals(plaintextBytes)
    ) {
      throw invalidEnvelope();
    }
    return plaintext;
  } catch (error) {
    if (error?.code === "INVALID_PASSWORD_ENVELOPE") throw error;
    throw invalidEnvelope();
  }
};
