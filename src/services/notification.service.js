import { isAccountMuted } from "./notificationMute.js";
import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { config } from "../config/env.js";
import { getIO, getUserSockets } from "../socket/socket.js";
import { createTaskLimiter } from "../utils/taskLimiter.js";
import { buildExpoPushMessage } from "../utils/expoPushMessage.js";
import { decodeChatMessageText } from "../utils/wallpaperActivity.js";

const scheduleNotification = createTaskLimiter(3, 500);
const scheduleGroupDelivery = createTaskLimiter(2);
const schedulePush = createTaskLimiter(4, 500);

// shortens text to fit a notification
function fitNotificationText(value, limit) {
  let bytes = 0;
  let text = "";
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) break;
    text += char;
  }
  return text || null;
}

// saves group notifications
export async function saveGroupNotifications(
  conn,
  {
    chatId,
    type,
    body,
    noticeId = null,
    assignmentId = null,
    recipients = null,
    excludeUserId = null,
  },
) {
  const { rows: members } = await conn.execute(
    `SELECT cm.USER_ID, c.TITLE, gm.GROUP_TYPE
     FROM CHAT_MEMBER cm
     JOIN CHAT c ON c.CHAT_ID = cm.CHAT_ID
     LEFT JOIN GROUP_METADATA gm ON gm.CHAT_ID = cm.CHAT_ID
     WHERE cm.CHAT_ID = :chatId AND cm.LEFT_AT IS NULL`,
    { chatId },
    { autoCommit: false, outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  const rows = (
    recipients
      ? members.filter(({ USER_ID }) => recipients.includes(Number(USER_ID)))
      : members
  ).filter(
    ({ USER_ID }) =>
      excludeUserId == null || Number(USER_ID) !== Number(excludeUserId),
  );
  if (!rows.length) return [];

  const safeBody = typeof body === "string" ? decodeChatMessageText(body) : body;
  // save the notification for every active member in the same transaction as the post
  const inserts = rows.map((row) => ({
    userId: row.USER_ID,
    type,
    title: fitNotificationText(row.TITLE || "Group Chat", 100),
    body: fitNotificationText(safeBody, 1000),
    chatId: Number(chatId),
    noticeId,
    assignmentId,
  }));
  const number = { type: oracledb.NUMBER };
  const result = await conn.executeMany(
    `INSERT INTO NOTIFICATION (USER_ID, TYPE, TITLE, BODY, CHAT_ID, NOTICE_ID, ASSIGNMENT_ID)
     VALUES (:userId, :type, :title, :body, :chatId, :noticeId, :assignmentId)
     RETURNING NOTIFICATION_ID, CREATED_AT INTO :notifId, :createdAt`,
    inserts,
    {
      autoCommit: false,
      bindDefs: {
        userId: number,
        chatId: number,
        noticeId: number,
        assignmentId: number,
        type: { type: oracledb.STRING, maxSize: 50 },
        title: { type: oracledb.STRING, maxSize: 100 },
        body: { type: oracledb.STRING, maxSize: 1000 },
        notifId: { ...number, dir: oracledb.BIND_OUT },
        createdAt: { type: oracledb.DATE, dir: oracledb.BIND_OUT },
      },
    },
  );
  return inserts.map((entry, index) => ({
    ...entry,
    groupType: rows[index]?.GROUP_TYPE || null,
    notificationId: result.outBinds[index].notifId[0],
    createdAt: result.outBinds[index].createdAt[0],
    isRead: "N",
  }));
}

// dispatches group notifications
export function dispatchGroupNotifications(notifications) {
  for (const notification of notifications) {
    scheduleGroupDelivery(async () => {
      const conn = await getConnection();
      try {
        await deliverNotification(conn, notification);
      } finally {
        await conn.close();
      }
    }).catch((error) =>
      console.warn("Group notification delivery failed:", error.message),
    );
  }
}

// checks whether chat is muted
async function isChatMuted(conn, userId, chatId) {
  if (!chatId) return false;
  const result = await conn.execute(
    `SELECT MUTED_UNTIL
     FROM CHAT_MUTE_PREFERENCES
     WHERE USER_ID = :userId AND CHAT_ID = :chatId`,
    { userId: Number(userId), chatId: Number(chatId) },
  );

  if (!result.rows || result.rows.length === 0) return false;

  const row = result.rows[0];
  const mutedUntil =
    row.MUTED_UNTIL || row.muted_until || (Array.isArray(row) ? row[0] : null);

  if (!mutedUntil) return false;

  return new Date(mutedUntil) > new Date();
}

// sends expo push to device
async function sendExpoPushToDevice(device, payload) {
  const { token } = device;
  try {
    const message = buildExpoPushMessage(
      device,
      payload,
      config.CLOUDINARY_CLOUD_NAME,
    );
    const response = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Accept-encoding": "gzip, deflate",
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify(message),
    });

    if (!response.ok) {
      throw new Error(`Expo push returned HTTP ${response.status}`);
    }
    const pushResult = await response.json();
    const tickets = pushResult?.data;
    const ticket = Array.isArray(tickets) ? tickets[0] : tickets;

    if (ticket?.details?.error === "DeviceNotRegistered") return { token };
    if (ticket?.status !== "ok") {
      throw new Error("Expo did not accept the push.");
    }
  } catch (error) {
    console.warn("Expo push dispatch error:", error.message);
  }
}

// sends expo push notifications
async function sendExpoPushNotifications(devices, payload) {
  const validDevices = devices.filter(
    ({ token }) =>
      typeof token === "string" &&
      (token.startsWith("ExponentPushToken[") ||
        token.startsWith("ExpoPushToken[")),
  );

  if (validDevices.length === 0) {
    console.warn("[Push Dispatch] No valid Expo push tokens found.");
    return;
  }

  // separate requests prevent tokens from different expo projects blocking each other
  const results = await Promise.allSettled(
    validDevices.map((device) =>
      schedulePush(() => sendExpoPushToDevice(device, payload)),
    ),
  );

  const invalidTokens = [];
  for (const result of results) {
    if (result.status === "rejected")
      console.warn("Expo push queue:", result.reason.message);
    else if (result.value) invalidTokens.push(result.value);
  }
  if (invalidTokens.length) {
    await scheduleNotification(async () => {
      const conn = await getConnection();
      try {
        await conn.executeMany(
          "DELETE FROM USER_DEVICE WHERE FCM_TOKEN = :token",
          invalidTokens,
          { autoCommit: true },
        );
      } finally {
        await conn.close();
      }
    });
  }
}

// creates and sends a notification
export const createAndSendNotification = (
  io,
  userSockets,
  {
    userId,
    type = "MESSAGE",
    title,
    body,
    chatId = null,
    assignmentId = null,
    senderProfilePicture = null,
  },
) =>
  scheduleNotification(async () => {
    let conn;
    try {
      conn = await getConnection();

      const result = await conn.execute(
        `INSERT INTO NOTIFICATION (USER_ID, TYPE, TITLE, BODY, CHAT_ID, ASSIGNMENT_ID)
       VALUES (:userId, :type, :title, :body, :chatId, :assignmentId)
       RETURNING NOTIFICATION_ID, CREATED_AT INTO :notifId, :createdAt`,
        {
          userId: Number(userId),
          type,
          title,
          body,
          chatId: chatId ? Number(chatId) : null,
          assignmentId: assignmentId ? Number(assignmentId) : null,
          notifId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
          createdAt: { type: oracledb.DATE, dir: oracledb.BIND_OUT },
        },
        { autoCommit: true },
      );

      const notificationId = result.outBinds.notifId[0];
      const createdAt = result.outBinds.createdAt[0];

      const notificationPayload = {
        notificationId,
        userId: Number(userId),
        type,
        title,
        body,
        chatId: chatId ? Number(chatId) : null,
        assignmentId: assignmentId ? Number(assignmentId) : null,
        isRead: "N",
        createdAt,
        action: {
          screen: assignmentId ? "SUBMISSION_SCREEN" : "CHAT_SCREEN",
          targetId: assignmentId || chatId,
        },
      };

      await deliverNotification(
        conn,
        notificationPayload,
        io,
        userSockets,
        senderProfilePicture,
      );
      return notificationPayload;
    } catch (err) {
      console.error("Failed to create notification:", err);
      throw err;
    } finally {
      if (conn) await conn.close();
    }
  });

// delivers notification
async function deliverNotification(
  conn,
  notificationPayload,
  io,
  userSockets,
  senderProfilePicture,
) {
  const { userId, chatId, type } = notificationPayload;
  const muted =
    (await isAccountMuted(conn, userId)) ||
    (chatId ? await isChatMuted(conn, userId, chatId) : false);
  // muted chats still refresh the inbox and badge without interrupting the user
  const livePayload = muted
    ? { ...notificationPayload, silent: true }
    : notificationPayload;
  try {
    const activeIo = io || getIO();
    const socketsMap = userSockets || getUserSockets();
    const userSocketEntry = socketsMap?.get(Number(userId));

    if (activeIo && userSocketEntry) {
      if (userSocketEntry instanceof Set) {
        for (const socketId of userSocketEntry) {
          activeIo.to(socketId).emit("notification:new", livePayload);
        }
      } else if (typeof userSocketEntry === "string") {
        activeIo.to(userSocketEntry).emit("notification:new", livePayload);
      }
    }
  } catch (socketErr) {
    console.warn("Socket notification emit skipped:", socketErr.message);
  }

  if (muted) return;

  // reply and mute actions belong to chat messages
  const tokenRes = await conn.execute(
    `SELECT FCM_TOKEN,
              MAX(CASE WHEN LOWER(TRIM(DEVICE_TYPE)) = 'android' THEN 1 ELSE 0 END) AS IS_ANDROID
       FROM USER_DEVICE
       WHERE USER_ID = :userId AND FCM_TOKEN IS NOT NULL
         AND (LINK_ID IS NULL OR EXISTS (
           SELECT 1 FROM LINKED_DEVICE d WHERE d.LINK_ID = USER_DEVICE.LINK_ID
             AND d.EXPIRES_AT > SYSTIMESTAMP AND d.REVOKED_AT IS NULL
         ))
       GROUP BY FCM_TOKEN`,
    { userId: Number(userId) },
  );

  const devices = (tokenRes.rows || []).map((row) => ({
    token: row.FCM_TOKEN ?? row[0],
    isAndroid: (row.IS_ANDROID ?? row[1]) === 1,
  }));

  if (devices.length > 0) {
    const safePushBody =
      typeof notificationPayload.body === "string"
        ? decodeChatMessageText(notificationPayload.body)
        : notificationPayload.body;
    sendExpoPushNotifications(devices, {
      ...notificationPayload,
      body: safePushBody,
      senderProfilePicture,
      categoryId: chatId && type === "MESSAGE" ? "CHAT_MESSAGE" : "GENERAL",
    }).catch((error) =>
      console.warn("Push token cleanup failed:", error.message),
    );
  }
}
