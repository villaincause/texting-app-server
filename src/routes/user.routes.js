import { authenticateToken } from "../middleware/auth.js";
import { handlePhoneChange } from "../controllers/phoneChange.controller.js";
import {
  handleGetProfile,
  handleUpdateProfile,
  handleChangePassword,
  handleGetUserById,
  handleBlockUser,
  handleUnblockUser,
  handleGetBlockedUsers,
  handleGetAllUsers, // <-- Add this controller function
} from "../controllers/user.controller.js";

// routes user requests to their handlers
export async function handleUserRoutes(req, res) {
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const pathname = parsedUrl.pathname;

  // Allow both /api/user and /api/users
  if (!pathname.startsWith("/api/user") && !pathname.startsWith("/api/users")) {
    return false;
  }

  // Verify Auth
  const user = authenticateToken(req, res);
  if (!user) return true; // Handled by auth middleware (401 response)

  const block = pathname.match(/^\/api\/user\/(\d+)\/block\/?$/);
  if (block && req.method === "POST") {
    await handleBlockUser(req, res, block[1]);
    return true;
  }
  if (block && req.method === "DELETE") {
    await handleUnblockUser(req, res, block[1]);
    return true;
  }

  if (
    req.method === "GET" &&
    (pathname === "/api/user/blocked" ||
      pathname === "/api/user/blocked/" ||
      pathname === "/api/users/blocked" ||
      pathname === "/api/users/blocked/")
  ) {
    await handleGetBlockedUsers(req, res);
    return true;
  }

  if (
    req.method === "POST" &&
    ["/api/user/profile/phone/send", "/api/user/profile/phone/verify"].includes(
      pathname,
    )
  ) {
    if (user.linkedDeviceId) {
      res.writeHead(403);
      res.end(
        JSON.stringify({
          error: "Sign in with your phone number to change it.",
        }),
      );
      return true;
    }
    await handlePhoneChange(req, res, pathname.endsWith("/verify"));
    return true;
  }

  if (
    (req.method === "POST" || req.method === "PUT") &&
    (pathname === "/api/user/profile/password" ||
      pathname === "/api/user/profile/password/")
  ) {
    await handleChangePassword(req, res);
    return true;
  }

  // GET /api/users - Fetch All Users
  if (
    (pathname === "/api/users" || pathname === "/api/users/") &&
    req.method === "GET"
  ) {
    if (typeof handleGetAllUsers === "function") {
      await handleGetAllUsers(req, res);
    } else {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "handleGetAllUsers is not implemented in controller.",
        }),
      );
    }
    return true;
  }

  // Profile Endpoints
  if (pathname === "/api/user/profile" || pathname === "/api/user/profile/") {
    if (req.method === "GET") {
      await handleGetProfile(req, res);
      return true;
    }

    if (req.method === "PUT") {
      await handleUpdateProfile(req, res);
      return true;
    }
  }

  // Dynamic Route: /api/user/:id
  const match = pathname.match(/^\/api\/user\/([^\/]+)\/?$/);
  if (match && req.method === "GET") {
    const targetUserId = match[1];
    await handleGetUserById(req, res, targetUserId);
    return true;
  }

  return false;
}
