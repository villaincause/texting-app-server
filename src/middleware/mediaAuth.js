import { authenticateToken } from "./auth.js";
import { verifyToken } from "../utils/jwt.js";
import { verifyMediaToken } from "../utils/mediaToken.js";

// authorizes media reads via Bearer auth OR a signed ?mt= token
export function authorizeMediaRequest(req, res) {
  const headerToken = req.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (headerToken && verifyToken(headerToken)) {
    const decoded = authenticateToken(req, res);
    if (decoded) return decoded;
    return null;
  }

  let mediaToken = null;
  try {
    mediaToken = new URL(req.url, `http://${req.headers.host || "localhost"}`)
      .searchParams.get("mt");
  } catch {
    mediaToken = null;
  }

  if (mediaToken) {
    const claims = verifyMediaToken(mediaToken);
    if (claims) {
      req.user = { userId: claims.userId };
      return req.user;
    }
  }

  if (!res.headersSent) {
    res.writeHead(401);
    res.end(JSON.stringify({ error: "Access denied. No token provided." }));
  }
  return null;
}
