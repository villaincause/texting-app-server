import { audienceFilter } from "../utils/groupRoles.js";
import { markDatabaseError } from "../utils/database-error.js";
import { getConnection } from "../config/database.js";
import { getIO } from "../socket/socket.js";

const announcementTypes =
  "('NOTICE', 'ANNOUNCEMENT', 'ASSIGNMENT', 'ASSIGNMENT_REMINDER', 'GROUP_UPDATE')";
const announcementMembership = `
  AND TYPE IN ${announcementTypes}
  AND (CHAT_ID IS NULL OR EXISTS (
    SELECT 1 FROM CHAT_MEMBER cm
    WHERE cm.CHAT_ID = NOTIFICATION.CHAT_ID AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
  ))`;

// sends response
const sendResponse = (res, statusCode, data) => {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};

// Save or refresh Expo Push Token in USER_DEVICE
export const registerPushToken = async (req, res, body, userId) => {
  const { pushToken, deviceName = null, deviceType = null } = body || {};
  const linkId = req.linkedDeviceId ?? null;

  if (!pushToken) {
    return sendResponse(res, 400, { error: "pushToken is required" });
  }

  let conn;
  try {
    conn = await getConnection();

    const existing = await conn.execute(
      `SELECT DEVICE_ID FROM USER_DEVICE WHERE FCM_TOKEN = :pushToken`,
      { pushToken },
    );

    if (existing.rows && existing.rows.length > 0) {
      await conn.execute(
        `UPDATE USER_DEVICE
         SET USER_ID = :userId,
             DEVICE_NAME = COALESCE(:deviceName, DEVICE_NAME),
             DEVICE_TYPE = COALESCE(:deviceType, DEVICE_TYPE),
             LINK_ID = :linkId,
             LAST_LOGIN = CURRENT_TIMESTAMP
         WHERE FCM_TOKEN = :pushToken`,
        { userId: Number(userId), deviceName, deviceType, pushToken, linkId },
        { autoCommit: true },
      );
    } else {
      await conn.execute(
        `INSERT INTO USER_DEVICE (USER_ID, DEVICE_NAME, DEVICE_TYPE, FCM_TOKEN, LAST_LOGIN, LINK_ID)
         VALUES (:userId, :deviceName, :deviceType, :pushToken, CURRENT_TIMESTAMP, :linkId)`,
        { userId: Number(userId), deviceName, deviceType, pushToken, linkId },
        { autoCommit: true },
      );
    }

    return sendResponse(res, 200, { message: "Push token registered" });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: err.message });
  } finally {
    if (conn) await conn.close();
  }
};

// Fetch user notifications
export const getUserNotifications = async (req, res, userId) => {
  let conn;
  try {
    conn = await getConnection();

    const announcements =
      new URL(req.url, "http://localhost").searchParams.get("category") ===
      "announcements";
    const result = await conn.execute(
      `SELECT NOTIFICATION_ID, TYPE, TITLE, BODY, CHAT_ID, ASSIGNMENT_ID, IS_READ, CREATED_AT, NOTICE_ID
       FROM NOTIFICATION
       WHERE USER_ID = :userId ${announcements ? announcementMembership : ""}
       ORDER BY CREATED_AT DESC, NOTIFICATION_ID DESC`,
      { userId: Number(userId) },
    );

    const notifications = (result.rows || []).map((row) => {
      const notifId = row.NOTIFICATION_ID ?? row[0];
      const type = row.TYPE ?? row[1];
      const title = row.TITLE ?? row[2];
      const body = row.BODY ?? row[3];
      const chatId = row.CHAT_ID ?? row[4];
      const assignmentId = row.ASSIGNMENT_ID ?? row[5];
      const isRead = row.IS_READ ?? row[6];
      const createdAt = row.CREATED_AT ?? row[7];
      const noticeId = row.NOTICE_ID ?? row[8] ?? null;

      return {
        notificationId: notifId,
        type,
        title,
        body,
        chatId,
        assignmentId,
        noticeId,
        isRead,
        createdAt,
        navigation: {
          target: assignmentId ? "ASSIGNMENT_SUBMISSION_SCREEN" : "CHAT_SCREEN",
          chatId,
          assignmentId,
        },
      };
    });

    return sendResponse(res, 200, { notifications });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: err.message });
  } finally {
    if (conn) await conn.close();
  }
};

// gets unread counts
export async function getUnreadCounts(req, res, userId) {
  let conn;
  try {
    conn = await getConnection();
    const { rows } = await conn.execute(
      `SELECT
        (SELECT COUNT(DISTINCT cm.CHAT_ID)
         FROM CHAT_MEMBER cm JOIN MESSAGE m ON m.CHAT_ID = cm.CHAT_ID AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID")}
         WHERE cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
           AND m.SENDER_ID <> :userId AND m.SENT_AT >= cm.JOINED_AT
           AND NVL(m.DELETED_FOR_ALL, 'N') <> 'Y'
           AND NOT EXISTS (
             SELECT 1 FROM MESSAGE_STATUS ms
             WHERE ms.MESSAGE_ID = m.MESSAGE_ID AND ms.USER_ID = :userId AND ms.STATUS = 'SEEN'
           )
           AND NOT EXISTS (
             SELECT 1 FROM MESSAGE_DELETE md
             WHERE md.MESSAGE_ID = m.MESSAGE_ID AND md.USER_ID = :userId
           )) AS UNREAD_CHATS,
        (SELECT COUNT(*) FROM NOTIFICATION
         WHERE USER_ID = :userId AND NVL(IS_READ, 'N') = 'N' ${announcementMembership}) AS UNREAD_ANNOUNCEMENTS
       FROM DUAL`,
      { userId: Number(userId) },
    );
    return sendResponse(res, 200, {
      unreadChats: rows[0].UNREAD_CHATS,
      unreadAnnouncements: rows[0].UNREAD_ANNOUNCEMENTS,
    });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: "Unable to load unread counts." });
  } finally {
    if (conn) await conn.close();
  }
}

// marks notification read
export async function markNotificationRead(req, res, userId, notificationId) {
  if (!Number.isSafeInteger(notificationId) || notificationId <= 0) {
    return sendResponse(res, 400, { error: "Invalid notification ID." });
  }
  let conn;
  try {
    conn = await getConnection();
    const result = await conn.execute(
      `UPDATE NOTIFICATION SET IS_READ = 'Y'
       WHERE USER_ID = :userId AND NOTIFICATION_ID = :notificationId AND NVL(IS_READ, 'N') = 'N'`,
      { userId: Number(userId), notificationId },
      { autoCommit: true },
    );
    if (result.rowsAffected) {
      try {
        getIO()
          .to(`user_${userId}`)
          .emit("notification:read", { notificationId });
      } catch (err) {
        console.warn("Notification read event failed:", err.message);
      }
    }
    return sendResponse(res, 200, { success: true });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, {
      error: "Unable to mark the notification read.",
    });
  } finally {
    if (conn) await conn.close();
  }
}

// Get Mute Status for a Chat
export const getChatMuteStatus = async (req, res, userId, chatId) => {
  let conn;
  try {
    conn = await getConnection();
    const result = await conn.execute(
      `SELECT MUTED_UNTIL
       FROM CHAT_MUTE_PREFERENCES
       WHERE USER_ID = :userId AND CHAT_ID = :chatId`,
      { userId: Number(userId), chatId: Number(chatId) },
    );

    if (!result.rows || result.rows.length === 0) {
      return sendResponse(res, 200, { isMuted: false, mutedUntil: null });
    }

    const row = result.rows[0];
    const mutedUntil = row.MUTED_UNTIL ?? (Array.isArray(row) ? row[0] : null);
    const isMuted = mutedUntil ? new Date(mutedUntil) > new Date() : false;

    return sendResponse(res, 200, {
      isMuted,
      mutedUntil: isMuted ? mutedUntil : null,
    });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: err.message });
  } finally {
    if (conn) await conn.close();
  }
};

// Set Mute Duration for a Chat
export const setChatMute = async (req, res, body, userId, chatId) => {
  const { muteOption } = body; // '15m', '1h', '2h', '6h', 'off', 'unmute'

  let mutedUntil = null;
  const now = new Date();

  if (muteOption === "15m") mutedUntil = new Date(now.getTime() + 15 * 60000);
  else if (muteOption === "1h")
    mutedUntil = new Date(now.getTime() + 60 * 60000);
  else if (muteOption === "2h")
    mutedUntil = new Date(now.getTime() + 120 * 60000);
  else if (muteOption === "6h")
    mutedUntil = new Date(now.getTime() + 360 * 60000);
  else if (muteOption === "off") mutedUntil = new Date("2099-12-31T23:59:59Z");
  else if (muteOption === "unmute") mutedUntil = null;
  else return sendResponse(res, 400, { error: "Invalid muteOption" });

  let conn;
  try {
    conn = await getConnection();

    if (mutedUntil === null) {
      await conn.execute(
        `DELETE FROM CHAT_MUTE_PREFERENCES WHERE USER_ID = :userId AND CHAT_ID = :chatId`,
        { userId: Number(userId), chatId: Number(chatId) },
        { autoCommit: true },
      );
      return sendResponse(res, 200, {
        message: "Chat unmuted successfully",
        isMuted: false,
      });
    }

    await conn.execute(
      `MERGE INTO CHAT_MUTE_PREFERENCES target
       USING (SELECT :userId AS u_id, :chatId AS c_id FROM DUAL) src
       ON (target.USER_ID = src.u_id AND target.CHAT_ID = src.c_id)
       WHEN MATCHED THEN 
         UPDATE SET MUTED_UNTIL = :mutedUntil
       WHEN NOT MATCHED THEN 
         INSERT (USER_ID, CHAT_ID, MUTED_UNTIL) VALUES (:userId, :chatId, :mutedUntil)`,
      { userId: Number(userId), chatId: Number(chatId), mutedUntil },
      { autoCommit: true },
    );

    return sendResponse(res, 200, {
      message: "Chat muted successfully",
      isMuted: true,
      mutedUntil,
    });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: err.message });
  } finally {
    if (conn) await conn.close();
  }
};
