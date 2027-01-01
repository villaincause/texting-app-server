import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { parseJsonBody } from "../utils/body.parser.js";
import { audienceFilter } from "../utils/groupRoles.js";
import {
  REACTION_OPTIONS,
  groupReactionRows,
  normalizeReaction,
} from "../utils/reactions.js";
import { createAndSendNotification } from "../services/notification.service.js";
import { getIO, notifyChatListChanged } from "../socket/socket.js";
import { decodeChatMessageText } from "../utils/wallpaperActivity.js";

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

// builds a short preview for reaction notifications
function buildMessageSnippet(message) {
  const rawText = message?.MESSAGE_TEXT
    ? String(decodeChatMessageText(message.MESSAGE_TEXT)).trim()
    : "";
  if (rawText) {
    const chars = Array.from(rawText);
    return chars.length > 60 ? `${chars.slice(0, 60).join("")}...` : rawText;
  }
  const type = String(message?.MESSAGE_TYPE || "TEXT").toUpperCase();
  if (type === "IMAGE") return "Photo";
  if (type === "VIDEO") return "Video";
  if (type === "AUDIO") return "Voice message";
  if (type === "DOCUMENT") return "Document";
  return "Message";
}

async function loadMessageReactions(connection, messageId) {
  const result = await connection.execute(
    `SELECT r.MESSAGE_ID, r.USER_ID, r.REACTION, r.CREATED_AT,
            u.USERNAME, u.FULL_NAME, u.PROFILE_PICTURE
     FROM MESSAGE_REACTION r
     JOIN USERS u ON u.USER_ID = r.USER_ID
     WHERE r.MESSAGE_ID = :messageId
     ORDER BY r.CREATED_AT ASC, r.REACTION_ID ASC`,
    { messageId: Number(messageId) },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  return groupReactionRows(result.rows || []);
}

// POST /api/messages/:messageId/reactions - atomic toggle/change/removal
export async function handleToggleMessageReaction(req, res, messageId) {
  const userId = Number(req.user?.userId);
  const numericMessageId = Number(messageId);
  if (!userId || !Number.isSafeInteger(numericMessageId) || numericMessageId <= 0) {
    return sendJson(res, 400, { error: "Invalid reaction request" });
  }

  let body = req.body;
  if (!body) {
    try {
      body = await parseJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: "Invalid JSON body" });
    }
  }
  const reaction = normalizeReaction(body?.reaction ?? body?.emoji);
  if (!reaction) {
    return sendJson(res, 400, {
      error: "Unsupported reaction",
      allowed: REACTION_OPTIONS.map((option) => option.emoji),
    });
  }

  let connection;
  try {
    connection = await getConnection();

    const messageResult = await connection.execute(
      `SELECT m.MESSAGE_ID, m.CHAT_ID, m.SENDER_ID, m.MESSAGE_TEXT,
              m.MESSAGE_TYPE, m.DELETED_FOR_ALL
       FROM MESSAGE m
       JOIN CHAT_MEMBER cm
         ON cm.CHAT_ID = m.CHAT_ID AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
       WHERE m.MESSAGE_ID = :messageId
         AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID")}
         AND NOT EXISTS (
           SELECT 1
           FROM CHAT_MEMBER peer
           JOIN CHAT direct_chat
             ON direct_chat.CHAT_ID = peer.CHAT_ID AND direct_chat.CHAT_TYPE = 'DIRECT'
           JOIN BLOCKED_USER b
             ON (b.USER_ID = :userId AND b.BLOCKED_USER_ID = peer.USER_ID)
             OR (b.USER_ID = peer.USER_ID AND b.BLOCKED_USER_ID = :userId)
           WHERE peer.CHAT_ID = m.CHAT_ID AND peer.USER_ID <> :userId
         )`,
      { messageId: numericMessageId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const message = messageResult.rows?.[0];
    if (!message) {
      return sendJson(res, 403, { error: "You cannot react to this message" });
    }
    if (message.DELETED_FOR_ALL === "Y") {
      return sendJson(res, 400, { error: "This message was deleted" });
    }

    const chatId = Number(message.CHAT_ID);
    const existingResult = await connection.execute(
      `SELECT REACTION FROM MESSAGE_REACTION
       WHERE MESSAGE_ID = :messageId AND USER_ID = :userId
       FOR UPDATE`,
      { messageId: numericMessageId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const existing = existingResult.rows?.[0]?.REACTION || null;

    let action;
    if (existing) {
      if (existing === reaction) {
        await connection.execute(
          `DELETE FROM MESSAGE_REACTION
           WHERE MESSAGE_ID = :messageId AND USER_ID = :userId`,
          { messageId: numericMessageId, userId },
          { autoCommit: false },
        );
        action = "removed";
      } else {
        await connection.execute(
          `UPDATE MESSAGE_REACTION
           SET REACTION = :reaction, CREATED_AT = CURRENT_TIMESTAMP
           WHERE MESSAGE_ID = :messageId AND USER_ID = :userId`,
          { reaction, messageId: numericMessageId, userId },
          { autoCommit: false },
        );
        action = "updated";
      }
    } else {
      await connection.execute(
        `INSERT INTO MESSAGE_REACTION (MESSAGE_ID, USER_ID, REACTION, CREATED_AT)
         VALUES (:messageId, :userId, :reaction, CURRENT_TIMESTAMP)`,
        { messageId: numericMessageId, userId, reaction },
        { autoCommit: false },
      );
      action = "added";
    }
    await connection.commit();

    const summary = await loadMessageReactions(connection, numericMessageId);
    const payload = {
      chatId,
      messageId: numericMessageId,
      action,
      reaction: action === "removed" ? null : reaction,
      userId,
      reactions: summary.reactions,
      details: summary.details,
      createdAt: new Date().toISOString(),
    };

    try {
      getIO().to(`chat_${chatId}`).emit("message_reaction_updated", payload);
    } catch (socketError) {
      console.warn("Reaction socket emit skipped:", socketError.message);
    }
    await notifyChatListChanged(connection, chatId);

    // notify the message owner on add/change, never on removal or self
    if (action !== "removed" && Number(message.SENDER_ID) !== userId) {
      const actorResult = await connection.execute(
        `SELECT FULL_NAME, USERNAME, PROFILE_PICTURE FROM USERS WHERE USER_ID = :userId`,
        { userId },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );
      const actor = actorResult.rows?.[0] || {};
      const actorName = actor.FULL_NAME || actor.USERNAME || "Someone";
      const snippet = buildMessageSnippet(message).replace(/"/g, "'");
      const body = `${actorName} reacted ${reaction} to: "${snippet}"`;
      createAndSendNotification(null, null, {
        userId: Number(message.SENDER_ID),
        type: "REACTION",
        title: actorName,
        body: body.length > 1000 ? `${body.slice(0, 997)}...` : body,
        chatId,
        senderProfilePicture: actor.PROFILE_PICTURE || null,
      }).catch((error) =>
        console.warn("Reaction notification failed:", error.message),
      );
    }

    return sendJson(res, 200, { success: true, ...payload });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch {}
    }
    console.error("Toggle Message Reaction Error:", error);
    return sendJson(res, 500, { error: "Failed to update reaction" });
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}
