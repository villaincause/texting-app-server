import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { config } from "../config/env.js";
import { getIO, getUserSockets } from "../socket/socket.js";
import { buildExpoPushMessage } from "../utils/expoPushMessage.js";

export const isChatMuted = async (userId, chatId) => {
  if (!chatId) return false;
  let conn;
  try {
    conn = await getConnection();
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
  } catch (err) {
    console.error("Error checking mute status:", err);
    return false;
  } finally {
    if (conn) await conn.close();
  }
};

async function sendExpoPushNotifications(devices, payload, conn = null) {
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

  // Send each token individually so tokens from different Expo projects
  // never trigger PUSH_TOO_MANY_EXPERIENCE_IDS and block valid devices
  await Promise.allSettled(
    validDevices.map(async (device) => {
      const { token: to } = device;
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
          body: JSON.stringify(message),
        });

        const pushResult = await response.json();
        console.log(
          `[Expo Push Response] (${to}):`,
          JSON.stringify(pushResult),
        );

        const ticket = Array.isArray(pushResult?.data)
          ? pushResult.data[0]
          : pushResult?.data;

        if (
          conn &&
          ticket?.status === "error" &&
          ticket?.details?.error === "DeviceNotRegistered"
        ) {
          await conn.execute(
            `DELETE FROM USER_DEVICE WHERE FCM_TOKEN = :token`,
            { token: to },
            { autoCommit: true },
          );
          console.log(`[Push Cleanup] Removed unregistered token: ${to}`);
        }
      } catch (err) {
        console.error(`Expo push dispatch error (${to}):`, err);
      }
    }),
  );
}

export const createAndSendNotification = async (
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
) => {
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

    const muted = chatId ? await isChatMuted(userId, chatId) : false;
    if (muted) {
      return notificationPayload;
    }

    // 1. Emit live socket event for in-app banner
    try {
      const activeIo = io || getIO();
      const socketsMap = userSockets || getUserSockets();
      const userSocketEntry = socketsMap?.get(Number(userId));

      if (activeIo && userSocketEntry) {
        if (userSocketEntry instanceof Set) {
          for (const socketId of userSocketEntry) {
            activeIo.to(socketId).emit("notification:new", notificationPayload);
          }
        } else if (typeof userSocketEntry === "string") {
          activeIo
            .to(userSocketEntry)
            .emit("notification:new", notificationPayload);
        }
      }
    } catch (socketErr) {
      console.warn("Socket notification emit skipped:", socketErr.message);
    }

    // 2. Dispatch OS push notification (with Reply & Mute actions when chatId exists)
    const tokenRes = await conn.execute(
      `SELECT FCM_TOKEN,
              MAX(CASE WHEN LOWER(TRIM(DEVICE_TYPE)) = 'android' THEN 1 ELSE 0 END) AS IS_ANDROID
       FROM USER_DEVICE
       WHERE USER_ID = :userId AND FCM_TOKEN IS NOT NULL
       GROUP BY FCM_TOKEN`,
      { userId: Number(userId) },
    );

    const devices = (tokenRes.rows || []).map((row) => ({
      token: row.FCM_TOKEN ?? row[0],
      isAndroid: (row.IS_ANDROID ?? row[1]) === 1,
    }));

    console.log(
      `[Push Dispatch] userId=${userId}, tokensFound=${devices.length}`,
    );

    if (devices.length > 0) {
      await sendExpoPushNotifications(
        devices,
        {
          ...notificationPayload,
          senderProfilePicture,
          categoryId: chatId && !assignmentId ? "CHAT_MESSAGE" : "GENERAL",
        },
        conn,
      );
    }

    return notificationPayload;
  } catch (err) {
    console.error("Failed to create notification:", err);
    throw err;
  } finally {
    if (conn) await conn.close();
  }
};
