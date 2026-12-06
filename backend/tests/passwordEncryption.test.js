import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  decryptPasswordEnvelope,
  getPasswordEncryptionKey,
} from "../utils/passwordEncryption.js";
import { validateStrongPassword } from "../utils/passwordPolicy.js";

const keyPair = crypto.generateKeyPairSync("rsa", {
  modulusLength: 3072,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const env = { PASSWORD_ENCRYPTION_PRIVATE_KEY: keyPair.privateKey };

const createEnvelope = (plaintext, purpose = "PASSWORD_CHANGE_NEW", publicKeyInfo = getPasswordEncryptionKey({ env })) => {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`password-envelope:v1:${purpose}:${publicKeyInfo.keyId}`, "utf8");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  const encryptedKey = crypto.publicEncrypt({
    key: keyPair.publicKey,
    padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: "sha256",
  }, key);
  return {
    version: 1,
    keyId: publicKeyInfo.keyId,
    purpose,
    encryptedKey: encryptedKey.toString("base64"),
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
};

test("password encryption key publishes only a public RSA key and stable key id", () => {
  const keyInfo = getPasswordEncryptionKey({ env });

  assert.equal(keyInfo.algorithm, "RSA-OAEP-256+A256GCM");
  assert.equal(keyInfo.publicKey.kty, "RSA");
  assert.equal(keyInfo.publicKey.key_ops[0], "encrypt");
  assert.equal("d" in keyInfo.publicKey, false);
  assert.equal(keyInfo.keyId.length, 64);
});

test("password encryption configuration errors distinguish missing and invalid keys", () => {
  assert.throws(
    () => getPasswordEncryptionKey({ env: {} }),
    { code: "PASSWORD_ENCRYPTION_KEY_MISSING", statusCode: 503 },
  );
  assert.throws(
    () => getPasswordEncryptionKey({ env: { PASSWORD_ENCRYPTION_PRIVATE_KEY: "not-a-private-key" } }),
    { code: "PASSWORD_ENCRYPTION_KEY_INVALID", statusCode: 503 },
  );
});

test("password encryption can load its private key from a file path", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "password-encryption-"));
  const privateKeyPath = path.join(directory, "private-key.pem");
  fs.writeFileSync(privateKeyPath, keyPair.privateKey);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const fileKeyInfo = getPasswordEncryptionKey({
    env: { PASSWORD_ENCRYPTION_PRIVATE_KEY_FILE: privateKeyPath },
  });
  assert.equal(fileKeyInfo.keyId, getPasswordEncryptionKey({ env }).keyId);
});

test("password encryption reports an unavailable private key file", () => {
  assert.throws(
    () => getPasswordEncryptionKey({ env: { PASSWORD_ENCRYPTION_PRIVATE_KEY_FILE: "missing-key.pem" } }),
    { code: "PASSWORD_ENCRYPTION_KEY_FILE_UNAVAILABLE", statusCode: 503 },
  );
});

test("password envelopes decrypt only for their declared purpose", () => {
  const envelope = createEnvelope("A-Strong9");

  assert.equal(
    decryptPasswordEnvelope(envelope, { expectedPurpose: "PASSWORD_CHANGE_NEW", env }),
    "A-Strong9",
  );
  assert.throws(
    () => decryptPasswordEnvelope(envelope, { expectedPurpose: "AUTH_LOGIN", env }),
    { code: "INVALID_PASSWORD_ENVELOPE" },
  );
});

test("tampered password envelopes are rejected", () => {
  const envelope = createEnvelope("A-Strong9");
  envelope.ciphertext = Buffer.from("tampered").toString("base64");

  assert.throws(
    () => decryptPasswordEnvelope(envelope, { expectedPurpose: "PASSWORD_CHANGE_NEW", env }),
    { code: "INVALID_PASSWORD_ENVELOPE" },
  );
});

test("strong password validation requires all requested character classes", () => {
  assert.equal(validateStrongPassword("Strong9!"), null);
  assert.match(validateStrongPassword("lowercase9!"), /uppercase/);
  assert.match(validateStrongPassword("UPPERCASE9!"), /lowercase/);
  assert.match(validateStrongPassword("StrongPwd!"), /number/);
  assert.match(validateStrongPassword("Strong123"), /special character/);
  assert.match(validateStrongPassword("Short1!"), /at least 8/);
});

test("strong password validation respects bcrypt's UTF-8 byte limit", () => {
  assert.equal(validateStrongPassword(`${"A".repeat(69)}a1!`), null);
  assert.match(validateStrongPassword(`${"A".repeat(70)}a1!`), /72 UTF-8 bytes/);
});
