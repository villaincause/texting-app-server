import { authenticateToken } from "../middleware/auth.js";
import {
  handleSendMessage,
  handleGetMessages,
  handleEditMessage,
  handleToggleStarMessage,
  handleDeleteMessage,
} from "../controllers/message.controller.js";

// routes message requests to their handlers
export async function handleMessageRoutes(req, res) {
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const pathname = parsedUrl.pathname;

  if (!pathname.startsWith("/api/messages")) return false;

  const user = authenticateToken(req, res);
  if (!user) return true;

  // POST /api/messages - Send Message
  if (
    (pathname === "/api/messages" || pathname === "/api/messages/") &&
    req.method === "POST"
  ) {
    await handleSendMessage(req, res);
    return true;
  }

  // POST /api/messages/:messageId/star - Toggle Star Message
  const starMatch = pathname.match(/^\/api\/messages\/(\d+)\/star\/?$/);
  if (starMatch && req.method === "POST") {
    await handleToggleStarMessage(req, res, starMatch[1]);
    return true;
  }

  // PATCH /api/messages/:messageId - Edit Own Message
  const editMatch = pathname.match(/^\/api\/messages\/(\d+)\/?$/);
  if (editMatch && req.method === "PATCH") {
    await handleEditMessage(req, res, editMatch[1]);
    return true;
  }

  // DELETE /api/messages/:messageId - Delete Message (me | everyone)
  const deleteMatch = pathname.match(/^\/api\/messages\/(\d+)\/?$/);
  if (deleteMatch && req.method === "DELETE") {
    await handleDeleteMessage(req, res, deleteMatch[1]);
    return true;
  }

  // GET /api/messages/:chatId - Fetch Messages
  const match = pathname.match(/^\/api\/messages\/(\d+)\/?$/);
  if (match && req.method === "GET") {
    await handleGetMessages(req, res, match[1]);
    return true;
  }

  return false;
}
