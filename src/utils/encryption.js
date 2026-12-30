import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const PREFIX = "enc:v1:";
const IV_LENGTH = 12; // 96-bit NIST-recommended IV for GCM

let cachedKey = null;

// gets encryption key
function getEncryptionKey() {
  if (cachedKey) return cachedKey;

  const rawKey = String(process.env.CHAT_ENCRYPTION_KEY || "").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(rawKey)) {
    throw new Error(
      "CHAT_ENCRYPTION_KEY must be a 64-character hex string (32 bytes). Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    );
  }

  cachedKey = Buffer.from(rawKey, "hex");
  return cachedKey;
}

// detects text stored with the encryption prefix
export function isEncrypted(value) {
  return typeof value === "string" && value.startsWith(PREFIX);
}

// encrypts text
export function encryptText(plainText) {
  if (plainText === null || plainText === undefined) {
    return null;
  }

  const text = String(plainText);
  if (text.length === 0 || isEncrypted(text)) {
    return text;
  }

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([
    cipher.update(text, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
}

// decrypts text
export function decryptText(cipherText) {
  if (cipherText === null || cipherText === undefined) {
    return cipherText;
  }

  const text = String(cipherText);
  if (!isEncrypted(text)) {
    // Legacy plaintext row — return as-is for backwards compatibility
    return text;
  }

  try {
    const parts = text.split(":");
    if (parts.length !== 5) {
      return "[Encrypted content unavailable]";
    }

    const [, , ivBase64, tagBase64, dataBase64] = parts;
    const key = getEncryptionKey();
    const iv = Buffer.from(ivBase64, "base64");
    const authTag = Buffer.from(tagBase64, "base64");
    const encryptedData = Buffer.from(dataBase64, "base64");

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([
      decipher.update(encryptedData),
      decipher.final(),
    ]);

    return decrypted.toString("utf8");
  } catch (err) {
    console.error("[Encryption] Decryption failed:", err.message);
    return "[Encrypted content unavailable]";
  }
}
