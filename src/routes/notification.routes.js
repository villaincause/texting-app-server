import { getConnection } from "../config/database.js";
import {
  getNotificationMute,
  setNotificationMute,
  validMuteDuration,
} from "../services/notificationMute.js";
import {
  getChatMuteStatus,
  getUnreadCounts,
  getUserNotifications,
  markNotificationRead,
  registerPushToken,
  setChatMute,
} from "../controllers/notification.controller.js";

// sends response
const sendResponse = (res, statusCode, data) => {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};

// routes notification requests to their handlers
export const handleNotificationRoutes = async (req, res, userId) => {
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const pathname = parsedUrl.pathname;
  const { method, body } = req;

  if (!userId) {
    sendResponse(res, 401, { error: "Unauthorized: Authentication required" });
    return true;
  }

  if (
    pathname === "/api/notifications/mute-all" &&
    ["GET", "PUT"].includes(method)
  ) {
    const minutes = body?.minutes;
    if (method === "PUT" && !validMuteDuration(minutes)) {
      sendResponse(res, 400, {
        error: "Choose 15 minutes, 16 minutes, or 24 hours.",
      });
      return true;
    }
    const connection = await getConnection();
    try {
      if (method === "PUT")
        await setNotificationMute(connection, userId, minutes);
      res.setHeader("Cache-Control", "no-store");
      sendResponse(res, 200, {
        mutedUntil: await getNotificationMute(connection, userId),
      });
    } finally {
      await connection.close();
    }
    return true;
  }

  // POST /api/notifications/register-token -> Save Expo push token
  if (pathname === "/api/notifications/register-token" && method === "POST") {
    await registerPushToken(req, res, body, userId);
    return true;
  }

  // GET /api/notifications -> Fetch all notifications for the user
  if (pathname === "/api/notifications" && method === "GET") {
    await getUserNotifications(req, res, userId);
    return true;
  }

  if (pathname === "/api/notifications/unread" && method === "GET") {
    await getUnreadCounts(req, res, userId);
    return true;
  }

  const readMatch = pathname.match(/^\/api\/notifications\/(\d+)\/read\/?$/);
  if (readMatch && method === "PATCH") {
    await markNotificationRead(req, res, userId, Number(readMatch[1]));
    return true;
  }

  // GET /api/notifications/mute/:chatId -> Check mute status for a chat
  const muteStatusMatch = pathname.match(
    /^\/api\/notifications\/mute\/([^/]+)\/?$/,
  );
  if (muteStatusMatch && method === "GET") {
    await getChatMuteStatus(req, res, userId, muteStatusMatch[1]);
    return true;
  }

  // POST /api/notifications/mute -> Mute or unmute notifications for a specific chat
  if (pathname === "/api/notifications/mute" && method === "POST") {
    const { chatId, muteOption } = body || {};

    if (!chatId) {
      sendResponse(res, 400, { error: "Missing required field: chatId" });
      return true;
    }

    if (!muteOption) {
      sendResponse(res, 400, { error: "Missing required field: muteOption" });
      return true;
    }

    await setChatMute(req, res, body, userId, chatId);
    return true;
  }

  return false;
};
