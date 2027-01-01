import { Server } from "socket.io";
import oracledb from "oracledb";
import { verifyToken } from "../utils/jwt.js";
import {
  authorizeDeviceSession,
  resolveDeviceSession,
  linkedDeviceRoom,
} from "../services/linkedDevices.js";
import {
  markChatSeen,
  markMessageDelivered,
  markMessageSeen,
} from "../services/messageStatus.service.js";
import { getConnection } from "../config/database.js";
import { canMemberSendInGroup } from "../utils/groupRoles.js";

let io = null;

const onlineUsers = new Map();

// adds user socket
const addUserSocket = (userId, socketId) => {
  const numericUserId = Number(userId);

  if (!onlineUsers.has(numericUserId)) {
    onlineUsers.set(numericUserId, new Set());
  }

  onlineUsers.get(numericUserId).add(socketId);
};

// removes user socket
const removeUserSocket = (userId, socketId) => {
  const numericUserId = Number(userId);
  const sockets = onlineUsers.get(numericUserId);

  if (!sockets) {
    return true;
  }

  sockets.delete(socketId);

  if (sockets.size === 0) {
    onlineUsers.delete(numericUserId);
    return true;
  }

  return false;
};

// sets user online
const setUserOnline = async (userId) => {
  let connection;

  try {
    connection = await getConnection();

    await connection.execute(
      `
        UPDATE USERS
        SET
          IS_ONLINE = 'Y',
          UPDATED_AT = CURRENT_TIMESTAMP
        WHERE USER_ID = :userId
      `,
      { userId: Number(userId) },
      { autoCommit: true },
    );
  } catch (error) {
    console.error(`[Socket] Failed to set user ${userId} ONLINE:`, error);
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (error) {
        console.error("[Socket] Failed to close DB connection:", error);
      }
    }
  }
};

// sets user offline
const setUserOffline = async (userId) => {
  let connection;

  try {
    connection = await getConnection();

    await connection.execute(
      `
        UPDATE USERS
        SET
          IS_ONLINE = 'N',
          LAST_SEEN = CURRENT_TIMESTAMP,
          UPDATED_AT = CURRENT_TIMESTAMP
        WHERE USER_ID = :userId
      `,
      { userId: Number(userId) },
      { autoCommit: true },
    );

    const result = await connection.execute(
      `
        SELECT LAST_SEEN
        FROM USERS
        WHERE USER_ID = :userId
      `,
      { userId: Number(userId) },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const row = result.rows?.[0];
    return row?.LAST_SEEN || null;
  } catch (error) {
    console.error(`[Socket] Failed to set user ${userId} OFFLINE:`, error);
    return null;
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (error) {
        console.error("[Socket] Failed to close DB connection:", error);
      }
    }
  }
};

// gets user presence
const getUserPresence = async (userId) => {
  let connection;

  try {
    connection = await getConnection();

    const result = await connection.execute(
      `
        SELECT
          USER_ID,
          LAST_SEEN
        FROM USERS
        WHERE USER_ID = :userId
      `,
      { userId: Number(userId) },
      { outFormat: 4002 },
    );

    const row = result.rows?.[0];

    if (!row) {
      return null;
    }

    return {
      userId: Number(row.USER_ID),
      status: isUserOnline(row.USER_ID) ? "ONLINE" : "OFFLINE",
      lastSeen: row.LAST_SEEN ? new Date(row.LAST_SEEN).toISOString() : null,
    };
  } catch (error) {
    console.error(`[Socket] Failed to get presence for user ${userId}:`, error);
    return null;
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (error) {
        console.error("[Socket] Failed to close DB connection:", error);
      }
    }
  }
};

// checks whether the user is allowed to emit typing indicators in a chat
const canSendTyping = async (chatId, userId) => {
  let connection;
  try {
    connection = await getConnection();
    const { rows } = await connection.execute(
      `SELECT
         c.CHAT_TYPE,
         cm.ROLE,
         gm.RESTRICT_MESSAGING,
         CASE WHEN c.CHAT_TYPE = 'DIRECT' AND EXISTS (
           SELECT 1 FROM CHAT_MEMBER peer
           JOIN BLOCKED_USER b ON
             (b.USER_ID = :userId AND b.BLOCKED_USER_ID = peer.USER_ID)
             OR (b.USER_ID = peer.USER_ID AND b.BLOCKED_USER_ID = :userId)
           WHERE peer.CHAT_ID = c.CHAT_ID AND peer.USER_ID <> :userId
         ) THEN 1 ELSE 0 END AS IS_BLOCKED
       FROM CHAT_MEMBER cm
       JOIN CHAT c ON c.CHAT_ID = cm.CHAT_ID
       LEFT JOIN GROUP_METADATA gm ON gm.CHAT_ID = c.CHAT_ID
       WHERE cm.CHAT_ID = :chatId AND cm.USER_ID = :userId
         AND cm.LEFT_AT IS NULL`,
      { chatId: Number(chatId), userId: Number(userId) },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const membership = rows[0];
    if (!membership || membership.IS_BLOCKED) return false;
    if (membership.CHAT_TYPE !== "GROUP") return true;
    return await canMemberSendInGroup(
      connection,
      Number(chatId),
      Number(userId),
      membership.ROLE,
      membership.RESTRICT_MESSAGING ?? "N",
    );
  } catch (error) {
    console.warn("[Socket] Typing permission check failed:", error.message);
    return false;
  } finally {
    if (connection) await connection.close().catch(() => {});
  }
};

// initializes socket
export const initializeSocket = (server) => {
  io = new Server(server, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"],
    },
  });

  console.log("Socket.IO initialized and ready for connections.");

  io.use((socket, next) => {
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.authorization?.split(" ")[1];

    if (!token) {
      return next(new Error("Authentication error: Token missing"));
    }

    const decoded = verifyToken(token);

    if (!decoded) {
      return next(new Error("Authentication error: Invalid or expired token"));
    }

    socket.user = decoded;
    socket.deviceSession = {
      id: resolveDeviceSession(decoded, token).id,
      token,
    };
    next();
  });

  io.on("connection", async (socket) => {
    const { exp } = socket.user;
    const { id: linkedDeviceId, token } = socket.deviceSession;
    if (linkedDeviceId) {
      // join before checking so unlinking also catches a socket starting up
      socket.join(linkedDeviceRoom(linkedDeviceId));
      const validation = authorizeDeviceSession(
        socket.user,
        token,
        socket.request,
      ).catch((error) => {
        console.error("Could not validate linked socket:", error);
        return false;
      });
      socket.use((_, next) => {
        validation.then((active) => {
          if (active && socket.connected) next();
        });
      });
      if (
        !(await validation) ||
        !socket.connected ||
        exp * 1000 <= Date.now()
      ) {
        socket.emit("device-session-ended");
        socket.disconnect(true);
        return;
      }
      const expiry = setTimeout(
        () => {
          socket.emit("device-session-ended");
          socket.disconnect(true);
        },
        exp * 1000 - Date.now(),
      );
      socket.once("disconnect", () => clearTimeout(expiry));
    }
    const userId = Number(socket.user.userId);
    console.log(`[Socket] User connected: ID ${userId} (Socket: ${socket.id})`);

    const alreadyOnline = onlineUsers.has(userId);
    addUserSocket(userId, socket.id);
    socket.join(`user_${userId}`);

    // marks the conversation as read for the current user
    socket.on("chat_seen", async (payload) => {
      const chatId = Number(payload?.chatId);
      const throughId = Number(payload?.throughId);
      if (
        ![chatId, throughId].every((id) => Number.isSafeInteger(id) && id > 0)
      )
        return;

      let connection;
      try {
        connection = await getConnection();
        const messageIds = await markChatSeen(connection, {
          chatId,
          userId,
          throughId,
        });
        // clear reaction unread state even when no messages were pending
        const reactionSeen = await connection.execute(
          `UPDATE CHAT_MEMBER
           SET LAST_REACTION_SEEN_AT = CURRENT_TIMESTAMP
           WHERE CHAT_ID = :chatId AND USER_ID = :userId AND LEFT_AT IS NULL`,
          { chatId, userId },
          { autoCommit: true },
        );
        if (messageIds.length > 0) {
          io.to(`chat_${chatId}`).emit("message_status", {
            chatId,
            messageIds,
            userId,
            status: "SEEN",
          });
        }
        if (messageIds.length > 0 || reactionSeen.rowsAffected > 0) {
          await notifyChatListChanged(connection, chatId);
        }
      } catch (error) {
        console.error("[Socket] chat_seen error:", error);
      } finally {
        if (connection) {
          await connection.close().catch((error) => {
            console.error(
              "[Socket] Failed to release chat seen connection:",
              error,
            );
          });
        }
      }
    });

    // sends the requested user’s presence to this device
    socket.on("get_user_status", async (payload) => {
      try {
        const targetUserId =
          typeof payload === "object" ? payload?.userId : payload;

        if (!targetUserId) return;

        const numericTargetUserId = Number(targetUserId);

        if (onlineUsers.has(numericTargetUserId)) {
          socket.emit("user_status", {
            userId: numericTargetUserId,
            status: "ONLINE",
            lastSeen: null,
          });
          return;
        }

        const presence = await getUserPresence(numericTargetUserId);
        if (presence) {
          socket.emit("user_status", presence);
        }
      } catch (error) {
        console.error("[Socket] get_user_status error:", error);
      }
    });

    const pendingJoins = new Map();

    // recheck active membership before subscribing to conversation data
    socket.on("join_chat", async (payload, acknowledge) => {
      const chatId = Number(
        typeof payload === "object" ? payload?.chatId : payload,
      );
      if (!Number.isSafeInteger(chatId) || chatId <= 0) return;
      const room = `chat_${chatId}`;
      const join = Symbol();
      pendingJoins.set(chatId, join);
      let connection;
      try {
        connection = await getConnection();
        const { rows } = await connection.execute(
          "SELECT 1 FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :userId AND LEFT_AT IS NULL",
          { chatId, userId },
        );
        if (pendingJoins.get(chatId) !== join || !socket.connected) return;
        if (rows.length) await socket.join(room);
        if (typeof acknowledge === "function")
          acknowledge({ joined: rows.length > 0 });
      } catch (error) {
        console.warn("Chat subscription failed:", error.message);
        if (typeof acknowledge === "function") acknowledge({ joined: false });
      } finally {
        if (pendingJoins.get(chatId) === join) pendingJoins.delete(chatId);
        if (connection)
          await connection
            .close()
            .catch((error) =>
              console.warn("Chat subscription release failed:", error.message),
            );
      }
    });

    socket.on("leave_chat", (payload) => {
      const chatId = Number(
        typeof payload === "object" ? payload?.chatId : payload,
      );
      if (!Number.isSafeInteger(chatId) || chatId <= 0) return;
      pendingJoins.delete(chatId);
      socket.leave(`chat_${chatId}`);
    });

    // records that a device received a message
    socket.on("message_delivered", async (payload) => {
      try {
        const messageId =
          typeof payload === "object" ? payload?.messageId : payload;
        const chatId = typeof payload === "object" ? payload?.chatId : null;

        if (!messageId) return;

        const result = await markMessageDelivered(messageId, userId);
        if (!result.success) return;

        if (chatId) {
          io.to(`chat_${chatId}`).emit("message_status", {
            messageId: Number(messageId),
            userId: Number(userId),
            status: result.status,
            statusTime: new Date().toISOString(),
          });
        }
      } catch (error) {
        console.error("[Socket] message_delivered error:", error);
      }
    });

    // records that a user read a message
    socket.on("message_seen", async (payload) => {
      try {
        const messageId =
          typeof payload === "object" ? payload?.messageId : payload;
        const chatId = typeof payload === "object" ? payload?.chatId : null;

        if (!messageId) return;

        const result = await markMessageSeen(messageId, userId);
        if (!result.success) return;

        if (chatId) {
          io.to(`chat_${chatId}`).emit("message_status", {
            messageId: Number(messageId),
            userId: Number(userId),
            status: result.status,
            statusTime: new Date().toISOString(),
          });
        }
      } catch (error) {
        console.error("[Socket] message_seen error:", error);
      }
    });

    const typingChats = new Set();
    const updateTyping = async (payload, isTyping) => {
      const chatId = Number(
        typeof payload === "object" ? payload?.chatId : payload,
      );
      if (
        !Number.isSafeInteger(chatId) ||
        chatId <= 0 ||
        !socket.rooms.has(`chat_${chatId}`) ||
        typingChats.has(chatId) === isTyping
      )
        return;
      if (isTyping && !(await canSendTyping(chatId, userId))) return;
      if (!socket.connected || !socket.rooms.has(`chat_${chatId}`)) return;
      if (typingChats.has(chatId) === isTyping) return;
      if (isTyping) typingChats.add(chatId);
      else typingChats.delete(chatId);
      socket.to(`chat_${chatId}`).emit("user_typing", {
        chatId,
        userId,
        username: socket.user.username,
        isTyping,
      });
    };
    // broadcasts typing state to the conversation
    socket.on("typing_start", (payload) => updateTyping(payload, true));
    socket.on("typing_stop", (payload) => updateTyping(payload, false));
    socket.on("leave_chat", (payload) => {
      typingChats.delete(
        Number(typeof payload === "object" ? payload?.chatId : payload),
      );
    });

    // cleans up the dropped connection and updates presence
    socket.on("disconnect", async (reason) => {
      console.log(
        `[Socket] User disconnected: ID ${userId}, reason: ${reason}`,
      );

      const becameOffline = removeUserSocket(userId, socket.id);

      if (!becameOffline) {
        return;
      }

      const lastSeen = await setUserOffline(userId);

      io.emit("user_status", {
        userId,
        status: "OFFLINE",
        lastSeen: lastSeen
          ? new Date(lastSeen).toISOString()
          : new Date().toISOString(),
      });
    });
    if (!alreadyOnline) {
      await setUserOnline(userId);

      io.emit("user_status", {
        userId,
        status: "ONLINE",
        lastSeen: null,
      });

      console.log(`[Socket] User ${userId} is now ONLINE`);
    }
  });

  return { io, userSockets: onlineUsers };
};

// returns the active socket server
export const getIO = () => {
  if (!io) {
    throw new Error("Socket.io has not been initialized!");
  }
  return io;
};

// gets user sockets
export const getUserSockets = () => onlineUsers;

// notify only current chat members, including devices outside the chat room
export async function notifyChatListChanged(connection, chatId) {
  try {
    const { rows } = await connection.execute(
      "SELECT USER_ID FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND LEFT_AT IS NULL",
      { chatId },
      { outFormat: 4002 },
    );
    if (rows.length) {
      getIO()
        .to(rows.map(({ USER_ID }) => `user_${USER_ID}`))
        .emit("chat_list_changed");
    }
  } catch (error) {
    console.warn("[Socket] Chat list update failed:", error.message);
  }
}

// checks whether user is online
export const isUserOnline = (userId) => {
  return onlineUsers.has(Number(userId));
};
