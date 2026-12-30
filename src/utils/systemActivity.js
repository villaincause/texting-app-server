import oracledb from "oracledb";
import { getIO } from "../socket/socket.js";
import {
  dispatchGroupNotifications,
  saveGroupNotifications,
} from "../services/notification.service.js";
import {
  encodeGroupActivity,
  SYSTEM_ACTIVITY_TYPE,
} from "./wallpaperActivity.js";

const dbOptions = { autoCommit: false, outFormat: oracledb.OUT_FORMAT_OBJECT };

// checks body flag or ?silent=1/true query param
export function parseSilentFlag(req) {
  if (req?.body?.silent === true) return true;
  if (!req?.url) return false;
  try {
    const silent = new URL(req.url, "http://localhost").searchParams.get(
      "silent",
    );
    return silent === "1" || silent === "true";
  } catch {
    return false;
  }
}

export function formatMemberList(names) {
  if (names.length <= 1) return names[0] || "a member";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

export async function getUserDisplayName(connection, userId, options = dbOptions) {
  const { rows } = await connection.execute(
    `SELECT FULL_NAME, USERNAME FROM USERS WHERE USER_ID = :userId`,
    { userId: Number(userId) },
    options,
  );
  return rows[0]?.FULL_NAME || rows[0]?.USERNAME || "A member";
}

// inserts an encrypted group activity row using MESSAGE_TYPE='TEXT' inside the caller's transaction
export async function insertGroupActivity(
  connection,
  { chatId, senderId, text, notify = true, excludeUserId = null },
) {
  const numericChatId = Number(chatId);
  const numericSenderId = Number(senderId);
  const senderRes = await connection.execute(
    `SELECT USERNAME, FULL_NAME, PROFILE_PICTURE FROM USERS WHERE USER_ID = :senderId`,
    { senderId: numericSenderId },
    dbOptions,
  );
  const sender = senderRes.rows[0] || {};
  const encrypted = encodeGroupActivity(text);

  const result = await connection.execute(
    `INSERT INTO MESSAGE (CHAT_ID, SENDER_ID, MESSAGE_TEXT, MESSAGE_TYPE)
     VALUES (:chatId, :senderId, :messageText, 'TEXT')
     RETURNING MESSAGE_ID INTO :messageId`,
    {
      chatId: numericChatId,
      senderId: numericSenderId,
      messageText: encrypted,
      messageId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
    },
    { autoCommit: false },
  );
  const messageId = result.outBinds.messageId[0];

  await connection.execute(
    `UPDATE CHAT SET LAST_MESSAGE_ID = :messageId WHERE CHAT_ID = :chatId`,
    { messageId, chatId: numericChatId },
    { autoCommit: false },
  );
  await connection.execute(
    `INSERT INTO MESSAGE_STATUS (MESSAGE_ID, USER_ID, STATUS)
     VALUES (:messageId, :senderId, 'SENT')`,
    { messageId, senderId: numericSenderId },
    { autoCommit: false },
  );

  const notifications = notify
    ? await saveGroupNotifications(connection, {
        chatId: numericChatId,
        type: "GROUP_UPDATE",
        body: text,
        excludeUserId,
      })
    : [];

  return {
    chatMessage: {
      MESSAGE_ID: messageId,
      CHAT_ID: numericChatId,
      SENDER_ID: numericSenderId,
      SENDER_FULL_NAME: sender.FULL_NAME || null,
      SENDER_USERNAME: sender.USERNAME || null,
      SENDER_PROFILE_PICTURE: sender.PROFILE_PICTURE || null,
      MESSAGE_TEXT: text,
      MESSAGE_TYPE: SYSTEM_ACTIVITY_TYPE,
      SENT_AT: new Date().toISOString(),
    },
    notifications,
  };
}

export function emitGroupActivity(chatId, activity) {
  if (!activity?.chatMessage) return;
  try {
    getIO().to(`chat_${chatId}`).emit("receive_message", activity.chatMessage);
  } catch (error) {
    console.warn("Group activity broadcast failed:", error.message);
  }
  if (activity.notifications?.length) {
    dispatchGroupNotifications(activity.notifications);
  }
}
