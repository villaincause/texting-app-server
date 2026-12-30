import crypto from "node:crypto";

const MEDIA_TOKEN_TTL_MS = 60 * 60 * 1000;

// resolves the media signing secret, failing closed when none is configured
function getMediaTokenSecret() {
  return process.env.MEDIA_TOKEN_SECRET || process.env.JWT_SECRET || null;
}

// signs a short-lived, read-only media token for a user
export function createMediaToken(userId) {
  const secret = getMediaTokenSecret();
  if (!secret || !userId) return null;
  const expiresAt = Date.now() + MEDIA_TOKEN_TTL_MS;
  const payload = Buffer.from(`${userId}.${expiresAt}`).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(`media:${payload}`)
    .digest("base64url");
  return { token: `${payload}.${signature}`, expiresAt };
}

// verifies a media token and returns its claims, or null when invalid
export function verifyMediaToken(token) {
  const secret = getMediaTokenSecret();
  if (!secret || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature) return null;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`media:${payload}`)
    .digest();
  let provided;
  try {
    provided = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (provided.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(provided, expected)) return null;

  let decoded;
  try {
    decoded = Buffer.from(payload, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const separator = decoded.lastIndexOf(".");
  if (separator <= 0) return null;
  const rawUserId = decoded.slice(0, separator);
  const rawExpiresAt = decoded.slice(separator + 1);
  const userId = Number(rawUserId);
  const expiresAt = Number(rawExpiresAt);
  if (!/^\d+$/.test(rawUserId)) return null;
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  return { userId, expiresAt };
}
