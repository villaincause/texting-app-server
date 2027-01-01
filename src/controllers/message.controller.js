import {
  audienceFilter,
  canMemberSendInGroup,
  GroupRoleError,
  loadAudience,
  postRoom,
  resolveAudience,
  respondRoleError,
  saveAudience,
} from "../utils/groupRoles.js";
import { markDatabaseError } from "../utils/database-error.js";
import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { createAndSendNotification } from "../services/notification.service.js";
import { getIO, getUserSockets } from "../socket/socket.js";
import { destroyCloudinaryAssets } from "../utils/cloudinary.delete.js";
import { decryptText, encryptText } from "../utils/encryption.js";
import {
  decodeChatMessage,
  encodeMentionedMessage,
  getNoticeMessageType,
  isSystemNotice,
  SYSTEM_ACTIVITY_TYPE,
  WALLPAPER_CHANGE_TYPE,
} from "../utils/wallpaperActivity.js";
import { findGroupMentions } from "../utils/groupMentions.js";

// loads mention members
async function loadMentionMembers(connection, chatId, senderId) {
  const { rows } = await connection.execute(
    `SELECT cm.USER_ID, u.USERNAME, u.FULL_NAME, cm.ROLE
     FROM CHAT_MEMBER cm
     JOIN CHAT c ON c.CHAT_ID = cm.CHAT_ID
     JOIN USERS u ON u.USER_ID = cm.USER_ID
     WHERE cm.CHAT_ID = :chatId AND cm.LEFT_AT IS NULL AND c.CHAT_TYPE = 'GROUP'
       AND EXISTS (
         SELECT 1 FROM CHAT_MEMBER sender
         WHERE sender.CHAT_ID = cm.CHAT_ID AND sender.USER_ID = :senderId
           AND sender.LEFT_AT IS NULL
       )`,
    { chatId: Number(chatId), senderId: Number(senderId) },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  return rows;
}

// decodes message content
function decodeMessageContent(message) {
  const { text, ranges } = decodeChatMessage(
    message.DELETED_FOR_ALL === "Y" ? null : message.MESSAGE_TEXT,
  );
  message.MESSAGE_TEXT = text;
  message.MENTION_RANGES = ranges;
}

// builds the notification text for a mention
function mentionNotification(senderLabel, text) {
  return {
    title: `${[...senderLabel].slice(0, 20).join("")} mentioned you`,
    body: [...text.trim()].slice(0, 240).join(""),
  };
}

// replay a committed message without broadcasting or notifying again
async function findSentMessage(
  connection,
  { chatId, senderId, clientMessageId },
) {
  const { rows } = await connection.execute(
    `SELECT m.MESSAGE_ID, m.CHAT_ID, m.SENDER_ID, m.MESSAGE_TEXT,
            m.MESSAGE_TYPE, m.REPLY_TO, m.IS_FORWARDED, m.IS_EDITED,
            m.DELETED_FOR_ALL, m.SENT_AT, m.CLIENT_MESSAGE_ID,
            u.FULL_NAME AS SENDER_FULL_NAME, u.USERNAME AS SENDER_USERNAME,
            u.PROFILE_PICTURE AS SENDER_PROFILE_PICTURE
     FROM MESSAGE m JOIN USERS u ON u.USER_ID = m.SENDER_ID
     WHERE m.CHAT_ID = :chatId AND m.SENDER_ID = :senderId
       AND m.CLIENT_MESSAGE_ID = :clientMessageId`,
    { chatId, senderId, clientMessageId },
  );
  const message = rows[0];
  if (!message) return null;

  decodeMessageContent(message);
  message.ATTACHMENTS = [];
  if (message.DELETED_FOR_ALL !== "Y") {
    const attachments = await connection.execute(
      `SELECT ATTACHMENT_ID, MESSAGE_ID, FILE_NAME, FILE_PATH AS URL, FILE_TYPE, FILE_SIZE,
              MEDIA_WIDTH AS WIDTH, MEDIA_HEIGHT AS HEIGHT, DURATION_SECONDS
       FROM ATTACHMENT WHERE MESSAGE_ID = :messageId ORDER BY ATTACHMENT_ID`,
      { messageId: message.MESSAGE_ID },
    );
    message.ATTACHMENTS = attachments.rows.map((attachment) => ({
      ...attachment,
      URL: decryptText(attachment.URL),
    }));
  }
  return message;
}

// Send a new message (supports replyTo, isForwarded & AES-256-GCM at rest)
export async function handleSendMessage(req, res) {
  const senderId = req.user?.userId;
  const {
    chatId,
    messageText = null,
    messageType = "TEXT",
    replyTo = null,
    isForwarded = false,
    attachments = [],
    clientMessageId = null,
    roleId = null,
  } = req.body || {};

  if (!chatId) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "chatId is required" }));
    }
    return;
  }

  if (
    clientMessageId !== null &&
    (typeof clientMessageId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(clientMessageId))
  ) {
    res.writeHead(400);
    return res.end(JSON.stringify({ error: "Invalid clientMessageId" }));
  }

  if (
    (messageText != null && typeof messageText !== "string") ||
    (attachments != null &&
      (!Array.isArray(attachments) ||
        attachments.some(
          (attachment) => !attachment || typeof attachment !== "object",
        )))
  ) {
    res.writeHead(400);
    return res.end(
      JSON.stringify({ error: "Invalid message content or attachments" }),
    );
  }

  const normalizedType = String(messageType).trim().toUpperCase();
  if (
    normalizedType === WALLPAPER_CHANGE_TYPE ||
    normalizedType === SYSTEM_ACTIVITY_TYPE
  ) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "Reserved message type" }));
    }
    return;
  }

  if (!messageText && (!attachments || attachments.length === 0)) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({
          error: "Message must contain either text or an attachment",
        }),
      );
    }
    return;
  }

  let encryptedMessageText = null;
  if (messageText) {
    encryptedMessageText = encryptText(messageText);
    if (Buffer.byteLength(encryptedMessageText, "utf8") > 4000) {
      if (!res.headersSent) {
        res.writeHead(400);
        return res.end(
          JSON.stringify({
            error: "Message exceeds maximum encrypted storage length",
          }),
        );
      }
      return;
    }
  }

  const forwardedFlag = isForwarded === true || isForwarded === "Y" ? "Y" : "N";

  let connection;
  try {
    connection = await getConnection();

    const memberCheckSql = `
      SELECT
        c.CHAT_TYPE,
        cm.ROLE,
        gm.RESTRICT_MESSAGING,
        CASE WHEN c.CHAT_TYPE = 'DIRECT' AND EXISTS (
          SELECT 1 FROM CHAT_MEMBER peer
          JOIN BLOCKED_USER b
            ON b.USER_ID = :senderId AND b.BLOCKED_USER_ID = peer.USER_ID
          WHERE peer.CHAT_ID = cm.CHAT_ID AND peer.USER_ID <> :senderId
        ) THEN 1 ELSE 0 END AS BLOCKED_BY_ME,
        CASE WHEN c.CHAT_TYPE = 'DIRECT' AND EXISTS (
          SELECT 1 FROM CHAT_MEMBER peer
          JOIN BLOCKED_USER b
            ON b.USER_ID = peer.USER_ID AND b.BLOCKED_USER_ID = :senderId
          WHERE peer.CHAT_ID = cm.CHAT_ID AND peer.USER_ID <> :senderId
        ) THEN 1 ELSE 0 END AS BLOCKED_BY_OTHER
      FROM CHAT_MEMBER cm
      JOIN CHAT c ON c.CHAT_ID = cm.CHAT_ID
      LEFT JOIN GROUP_METADATA gm ON gm.CHAT_ID = c.CHAT_ID
      WHERE cm.CHAT_ID = :chatId AND cm.USER_ID = :senderId
        AND cm.LEFT_AT IS NULL
    `;
    const memberResult = await connection.execute(
      memberCheckSql,
      { chatId, senderId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const membership = memberResult.rows[0];
    if (!membership || membership.BLOCKED_BY_ME || membership.BLOCKED_BY_OTHER) {
      const errorMessage = !membership
        ? "You can't send messages to this chat."
        : membership.BLOCKED_BY_ME
          ? "You blocked this contact. Unblock them to send messages."
          : "You can't send messages to this user.";
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(JSON.stringify({ error: errorMessage }));
      }
      return;
    }

    if (membership.CHAT_TYPE === "GROUP") {
      const allowedToSend = await canMemberSendInGroup(
        connection,
        chatId,
        senderId,
        membership.ROLE,
        membership.RESTRICT_MESSAGING ?? "N",
      );
      if (!allowedToSend) {
        if (!res.headersSent) {
          res.writeHead(403, { "Content-Type": "application/json" });
          return res.end(
            JSON.stringify({
              error: "Only selected roles can send messages in this group.",
              code: "MESSAGING_RESTRICTED",
            }),
          );
        }
        return;
      }
    }

    let recipients = await resolveAudience(
      connection,
      chatId,
      senderId,
      roleId,
    );
    if (replyTo != null) {
      const { rows } = await connection.execute(
        `SELECT m.MESSAGE_ID FROM MESSAGE m WHERE m.MESSAGE_ID = :replyTo
           AND m.CHAT_ID = :chatId AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID", ":senderId")}`,
        { replyTo, chatId, senderId },
      );
      if (!rows.length)
        throw new GroupRoleError(400, "This reply is unavailable.");
      const originalAudience = await loadAudience(
        connection,
        "MESSAGE",
        Number(replyTo),
        chatId,
      );
      if (originalAudience) {
        if (recipients?.some((id) => !originalAudience.includes(id))) {
          throw new GroupRoleError(
            400,
            "Choose an audience that can see the original message.",
          );
        }
        recipients ??= originalAudience;
      }
    }

    const senderSql = `
      SELECT USERNAME, FULL_NAME, PROFILE_PICTURE 
      FROM USERS WHERE USER_ID = :senderId
    `;
    const senderResult = await connection.execute(
      senderSql,
      { senderId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const senderInfo = senderResult.rows[0] || {};

    const mentionMembers =
      forwardedFlag === "N" && messageText?.includes("@")
        ? await loadMentionMembers(connection, chatId, senderId)
        : [];
    const mentions = findGroupMentions(
      messageText || "",
      mentionMembers,
      senderId,
    );
    if (mentions.ranges.length) {
      encryptedMessageText = encodeMentionedMessage(
        messageText,
        mentions.ranges,
      );
      if (Buffer.byteLength(encryptedMessageText, "utf8") > 4000) {
        res.writeHead(400);
        return res.end(
          JSON.stringify({
            error: "Message with mentions exceeds maximum storage length",
          }),
        );
      }
    }

    const insertMessageSql = `
      INSERT INTO MESSAGE (CHAT_ID, SENDER_ID, MESSAGE_TEXT, MESSAGE_TYPE, REPLY_TO, IS_FORWARDED${clientMessageId ? ", CLIENT_MESSAGE_ID" : ""})
      VALUES (:chatId, :senderId, :messageText, :messageType, :replyTo, :isForwarded${clientMessageId ? ", :clientMessageId" : ""})
      RETURNING MESSAGE_ID INTO :messageId
    `;

    const messageBindVars = {
      chatId,
      senderId,
      messageText: encryptedMessageText,
      messageType,
      replyTo,
      isForwarded: forwardedFlag,
      ...(clientMessageId ? { clientMessageId } : {}),
      messageId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
    };

    let messageResult;
    try {
      messageResult = await connection.execute(
        insertMessageSql,
        messageBindVars,
        { autoCommit: false },
      );
    } catch (error) {
      if (!clientMessageId || error.errorNum !== 1) throw error;
      const data = await findSentMessage(connection, {
        chatId,
        senderId,
        clientMessageId,
      });
      if (!data) throw error;
      res.writeHead(200);
      return res.end(JSON.stringify({ message: "Message already sent", data }));
    }
    const newMessageId = messageResult.outBinds.messageId[0];

    const insertedAttachments = [];
    if (attachments && attachments.length > 0) {
      const metadataColumns = clientMessageId
        ? ", MEDIA_WIDTH, MEDIA_HEIGHT, DURATION_SECONDS"
        : "";
      const metadataValues = clientMessageId
        ? ", :width, :height, :duration"
        : "";
      const insertAttachmentSql = `
        INSERT INTO ATTACHMENT (MESSAGE_ID, FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE${metadataColumns})
        VALUES (:messageId, :fileName, :filePath, :fileType, :fileSize${metadataValues})
        RETURNING ATTACHMENT_ID INTO :attId
      `;

      for (const att of attachments) {
        const plainFilePath =
          att.url || att.URL || att.filePath || att.FILE_PATH;
        if (!plainFilePath) continue;

        const encryptedFilePath = encryptText(plainFilePath);
        const fileName = att.fileName || att.FILE_NAME || null;
        const fileType = att.fileType || att.FILE_TYPE || null;
        const fileSize = att.fileSize || att.FILE_SIZE || null;

        const width =
          Number.isInteger(att.width) && att.width > 0 && att.width < 1_000_000
            ? att.width
            : null;
        const height =
          Number.isInteger(att.height) &&
          att.height > 0 &&
          att.height < 1_000_000
            ? att.height
            : null;
        const duration =
          Number.isFinite(att.durationSeconds) &&
          att.durationSeconds > 0 &&
          att.durationSeconds < 100_000
            ? att.durationSeconds
            : null;
        const attBindVars = {
          messageId: newMessageId,
          fileName,
          filePath: encryptedFilePath,
          fileType,
          fileSize,
          ...(clientMessageId ? { width, height, duration } : {}),
          attId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        };
        const attRes = await connection.execute(
          insertAttachmentSql,
          attBindVars,
          { autoCommit: false },
        );
        insertedAttachments.push({
          ATTACHMENT_ID: attRes.outBinds.attId[0],
          MESSAGE_ID: newMessageId,
          FILE_NAME: fileName,
          URL: plainFilePath,
          FILE_TYPE: fileType,
          FILE_SIZE: fileSize,
          ...(clientMessageId
            ? { WIDTH: width, HEIGHT: height, DURATION_SECONDS: duration }
            : {}),
        });
      }
    }

    await connection.execute(
      `UPDATE CHAT SET LAST_MESSAGE_ID = :newMessageId WHERE CHAT_ID = :chatId`,
      { newMessageId, chatId },
      { autoCommit: false },
    );

    await connection.execute(
      `INSERT INTO MESSAGE_STATUS (MESSAGE_ID, USER_ID, STATUS)
       VALUES (:newMessageId, :senderId, 'SENT')`,
      { newMessageId, senderId },
      { autoCommit: false },
    );

    await saveAudience(connection, chatId, "MESSAGE", newMessageId, recipients);
    await connection.commit();

    const sentAt = new Date().toISOString();

    const messagePayload = {
      MESSAGE_ID: newMessageId,
      ...(clientMessageId ? { CLIENT_MESSAGE_ID: clientMessageId } : {}),
      CHAT_ID: Number(chatId),
      SENDER_ID: senderId,
      SENDER_USERNAME: senderInfo.USERNAME,
      SENDER_FULL_NAME: senderInfo.FULL_NAME,
      SENDER_PROFILE_PICTURE: senderInfo.PROFILE_PICTURE,
      MESSAGE_TEXT: messageText,
      MENTION_RANGES: mentions.ranges,
      MESSAGE_TYPE: messageType,
      REPLY_TO: replyTo,
      IS_FORWARDED: forwardedFlag,
      IS_EDITED: "N",
      IS_STARRED: "N",
      DELETED_FOR_ALL: "N",
      SENT_AT: sentAt,
      ATTACHMENTS: insertedAttachments,
    };

    let io = null;
    try {
      io = getIO();
      postRoom(io, chatId, recipients).emit("receive_message", messagePayload);
    } catch (socketErr) {
      console.warn("Socket broadcast warning:", socketErr.message);
    }

    // acknowledge the committed write before loading notification recipients
    if (!res.headersSent) {
      res.writeHead(201);
      res.end(
        JSON.stringify({
          message: "Message sent successfully",
          data: messagePayload,
        }),
      );
    }

    try {
      const recipientsRes = await connection.execute(
        `SELECT cm.USER_ID, c.CHAT_TYPE, c.TITLE
         FROM CHAT_MEMBER cm
         JOIN CHAT c ON cm.CHAT_ID = c.CHAT_ID
         WHERE cm.CHAT_ID = :chatId
           AND cm.LEFT_AT IS NULL`,
        { chatId: Number(chatId) },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );

      const members = recipientsRes.rows.filter(
        ({ USER_ID }) => !recipients || recipients.includes(Number(USER_ID)),
      );
      if (io && members.length) {
        const preview = {
          chatId: Number(chatId),
          messageId: newMessageId,
          sentAt,
          senderId: Number(senderId),
          messageType,
          text: messageText?.slice(0, 41) ?? null,
        };
        io.to(members.map(({ USER_ID }) => `user_${USER_ID}`)).emit(
          "chat_list_changed",
          preview,
        );
      }
      const senderLabel =
        senderInfo.FULL_NAME || senderInfo.USERNAME || "New Message";
      const previewBody =
        messageText?.trim() ||
        (messageType === "AUDIO"
          ? "Sent a voice message"
          : insertedAttachments.length > 0
            ? `Sent ${insertedAttachments[0].FILE_NAME || "an attachment"}`
            : "Sent a message");

      const userSockets = getUserSockets();

      for (const row of members) {
        if (Number(row.USER_ID) === Number(senderId)) continue;
        const notifTitle =
          row.CHAT_TYPE === "GROUP" && row.TITLE
            ? `${senderLabel} • ${row.TITLE}`
            : senderLabel;

        createAndSendNotification(io, userSockets, {
          userId: row.USER_ID,
          type: "MESSAGE",
          ...(mentions.recipientIds.has(Number(row.USER_ID))
            ? mentionNotification(senderLabel, messageText)
            : { title: notifTitle, body: previewBody }),
          chatId: Number(chatId),
          senderProfilePicture: senderInfo.PROFILE_PICTURE,
        }).catch((nErr) =>
          console.warn("Recipient notification error:", nErr.message),
        );
      }
    } catch (notifErr) {
      console.warn("Notification dispatch warning:", notifErr.message);
    }
  } catch (err) {
    if (respondRoleError(res, err)) return;
    console.error("Send Message Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch {}
    }
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to send message" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// Fetch message history with cursor pagination, decryption, per-user IS_STARRED & delete filtering
export async function handleGetMessages(req, res, chatId) {
  const userId = req.user?.userId;
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const limit = Math.min(
    Math.max(parseInt(parsedUrl.searchParams.get("limit"), 10) || 25, 1),
    50,
  );
  const offset = Math.max(
    parseInt(parsedUrl.searchParams.get("offset"), 10) || 0,
    0,
  );
  const beforeId = parsedUrl.searchParams.get("beforeId")
    ? Number(parsedUrl.searchParams.get("beforeId"))
    : null;
  const afterId = parsedUrl.searchParams.get("afterId")
    ? Number(parsedUrl.searchParams.get("afterId"))
    : null;

  let connection;
  try {
    connection = await getConnection();

    const memberCheckSql = `
      SELECT 1 FROM CHAT_MEMBER 
      WHERE CHAT_ID = :chatId AND USER_ID = :userId AND LEFT_AT IS NULL
    `;
    const memberResult = await connection.execute(memberCheckSql, {
      chatId,
      userId,
    });

    if (memberResult.rows.length === 0) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({ error: "Access denied to this chat history" }),
        );
      }
      return;
    }

    const fetchLimit = limit + 1;
    let filterClause = `
      m.CHAT_ID = :chatId
      AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID")}
      AND NOT EXISTS (
        SELECT 1
        FROM MESSAGE_DELETE md
        WHERE md.MESSAGE_ID = m.MESSAGE_ID
          AND md.USER_ID = :userId
      )
    `;
    let paginationClause = `OFFSET :offset ROWS FETCH NEXT :fetchLimit ROWS ONLY`;
    const binds = {
      chatId: Number(chatId),
      userId: Number(userId),
      fetchLimit,
    };

    const syncForward = afterId && parsedUrl.searchParams.get("sync") === "1";
    if (afterId) {
      filterClause += ` AND m.MESSAGE_ID > :afterId`;
      paginationClause = `FETCH FIRST :fetchLimit ROWS ONLY`;
      binds.afterId = afterId;
    } else if (beforeId) {
      filterClause += ` AND m.MESSAGE_ID < :beforeId`;
      paginationClause = `FETCH FIRST :fetchLimit ROWS ONLY`;
      binds.beforeId = beforeId;
    } else {
      binds.offset = offset;
    }

    const messageSql = `
      SELECT * FROM (
        SELECT 
          m.MESSAGE_ID,
          ${parsedUrl.searchParams.get("clientIds") === "1" ? "m.CLIENT_MESSAGE_ID," : ""}
          m.CHAT_ID,
          m.SENDER_ID,
          u.USERNAME AS SENDER_USERNAME,
          u.FULL_NAME AS SENDER_FULL_NAME,
          u.PROFILE_PICTURE AS SENDER_PROFILE_PICTURE,
          m.MESSAGE_TEXT,
          m.MESSAGE_TYPE,
          m.REPLY_TO,
          m.IS_FORWARDED,
          m.IS_EDITED,
          m.DELETED_FOR_ALL,
          m.SENT_AT,
          CASE WHEN m.SENDER_ID = :userId AND EXISTS (
            SELECT 1 FROM MESSAGE_STATUS receipt
            WHERE receipt.MESSAGE_ID = m.MESSAGE_ID
              AND receipt.USER_ID <> m.SENDER_ID AND receipt.STATUS = 'SEEN'
          ) THEN 'SEEN' ELSE 'SENT' END AS MESSAGE_STATUS,
          CASE WHEN sm.STAR_ID IS NOT NULL THEN 'Y' ELSE 'N' END AS IS_STARRED
        FROM MESSAGE m
        JOIN USERS u ON m.SENDER_ID = u.USER_ID
        LEFT JOIN STARRED_MESSAGE sm
          ON sm.MESSAGE_ID = m.MESSAGE_ID
          AND sm.USER_ID = :userId
        WHERE ${filterClause}
        ORDER BY ${syncForward ? "m.MESSAGE_ID ASC" : "m.SENT_AT DESC, m.MESSAGE_ID DESC"}
        ${paginationClause}
      )
      ORDER BY ${syncForward ? "MESSAGE_ID ASC" : "SENT_AT ASC, MESSAGE_ID ASC"}
    `;

    const messageResult = await connection.execute(messageSql, binds, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    });

    let messages = messageResult.rows || [];
    const hasMore =
      (!afterId || Boolean(syncForward)) && messages.length > limit;

    if (messages.length > limit) {
      messages = syncForward
        ? messages.slice(0, limit)
        : messages.slice(-limit);
    }

    if (messages.length > 0) {
      const messageIds = messages.map((m) => m.MESSAGE_ID);

      const attachmentSql = `
        SELECT 
          ATTACHMENT_ID,
          MESSAGE_ID,
          FILE_NAME,
          FILE_PATH AS URL,
          FILE_TYPE,
          FILE_SIZE
          ${
            parsedUrl.searchParams.get("clientIds") === "1"
              ? ", MEDIA_WIDTH AS WIDTH, MEDIA_HEIGHT AS HEIGHT, DURATION_SECONDS"
              : ""
          }
        FROM ATTACHMENT
        WHERE MESSAGE_ID IN (${messageIds.map((_, i) => `:id${i}`).join(",")})
        ORDER BY ATTACHMENT_ID
      `;

      const attachmentBinds = {};
      messageIds.forEach((id, index) => {
        attachmentBinds[`id${index}`] = id;
      });

      const [attachmentResult, submissionResult] = await Promise.all([
        connection.execute(attachmentSql, attachmentBinds, {
          outFormat: oracledb.OUT_FORMAT_OBJECT,
        }),
        connection.execute(
          `SELECT s.MESSAGE_ID, s.ASSIGNMENT_ID, s.SUBMITTED_IDENTIFIER,
                  a.TITLE AS ASSIGNMENT_TITLE, gm.GROUP_TYPE,
                  u.FULL_NAME AS STUDENT_NAME, u.USERNAME AS STUDENT_USERNAME
           FROM ASSIGNMENT_SUBMISSION s
           JOIN ASSIGNMENT a ON a.ASSIGNMENT_ID = s.ASSIGNMENT_ID
           JOIN USERS u ON u.USER_ID = s.USER_ID
           LEFT JOIN GROUP_METADATA gm ON gm.CHAT_ID = a.CHAT_ID
           WHERE s.MESSAGE_ID IN (${messageIds.map((_, i) => `:id${i}`).join(",")})`,
          attachmentBinds,
          { outFormat: oracledb.OUT_FORMAT_OBJECT },
        ),
      ]);

      const reactionPlaceholders = messageIds
        .map((_, index) => ":rid" + index)
        .join(",");
      const reactionBinds = {};
      messageIds.forEach((id, index) => {
        reactionBinds["rid" + index] = id;
      });
      const reactionResult = await connection.execute(
        "SELECT r.MESSAGE_ID, r.USER_ID, r.REACTION, r.CREATED_AT, " +
          "u.USERNAME, u.FULL_NAME, u.PROFILE_PICTURE " +
          "FROM MESSAGE_REACTION r JOIN USERS u ON u.USER_ID = r.USER_ID " +
          "WHERE r.MESSAGE_ID IN (" + reactionPlaceholders + ") " +
          "ORDER BY r.CREATED_AT ASC, r.REACTION_ID ASC",
        reactionBinds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );

      const attachmentMap = {};
      attachmentResult.rows.forEach((att) => {
        if (!attachmentMap[att.MESSAGE_ID]) {
          attachmentMap[att.MESSAGE_ID] = [];
        }
        attachmentMap[att.MESSAGE_ID].push({
          ...att,
          URL: decryptText(att.URL),
        });
      });

      const submissionMap = {};
      submissionResult.rows.forEach((row) => {
        submissionMap[row.MESSAGE_ID] = {
          assignmentId: Number(row.ASSIGNMENT_ID),
          assignmentTitle: row.ASSIGNMENT_TITLE || "",
          groupType: row.GROUP_TYPE || "STUDY",
          searchQuery:
            row.SUBMITTED_IDENTIFIER ||
            row.STUDENT_NAME ||
            row.STUDENT_USERNAME ||
            "",
        };
      });

      const reactionMap = {};
      (reactionResult.rows || []).forEach((r) => {
        if (!reactionMap[r.MESSAGE_ID]) {
          reactionMap[r.MESSAGE_ID] = { reactions: [], details: [] };
        }
        const row = reactionMap[r.MESSAGE_ID];
        const detail = {
          userId: Number(r.USER_ID),
          username: r.USERNAME || null,
          fullName: r.FULL_NAME || null,
          profilePicture: r.PROFILE_PICTURE || null,
          emoji: r.REACTION,
        };
        row.details.push(detail);
        const group = row.reactions.find((item) => item.emoji === r.REACTION);
        if (group) {
          group.count += 1;
          group.userIds.push(detail.userId);
        } else {
          row.reactions.push({
            emoji: r.REACTION,
            count: 1,
            userIds: [detail.userId],
          });
        }
      });

      messages.forEach((m) => {
        const reactionInfo = reactionMap[m.MESSAGE_ID];
        m.REACTIONS = reactionInfo ? reactionInfo.reactions : [];
        m.REACTION_DETAILS = reactionInfo ? reactionInfo.details : [];
        const noticeType = getNoticeMessageType(m.MESSAGE_TEXT);
        if (noticeType) m.MESSAGE_TYPE = noticeType;
        decodeMessageContent(m);
        if (m.DELETED_FOR_ALL === "Y") {
          m.ATTACHMENTS = [];
        } else {
          m.ATTACHMENTS = attachmentMap[m.MESSAGE_ID] || [];
          if (submissionMap[m.MESSAGE_ID]) {
            m.SUBMISSION_REF = submissionMap[m.MESSAGE_ID];
          }
        }
      });
    }

    const oldestMessageId = messages.length > 0 ? messages[0].MESSAGE_ID : null;

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          chatId: Number(chatId),
          messages,
          limit,
          offset,
          hasMore,
          oldestMessageId,
        }),
      );
    }
  } catch (err) {
    console.error("Fetch Messages Error:", err);
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to retrieve messages" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// PATCH /api/messages/:messageId - Edit sender's own text message
export async function handleEditMessage(req, res, messageId) {
  const userId = req.user?.userId;
  const trimmedText = String(req.body?.messageText || "").trim();

  if (!trimmedText) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({ error: "Updated message text is required" }),
      );
    }
    return;
  }

  let encryptedText = encryptText(trimmedText);
  if (Buffer.byteLength(encryptedText, "utf8") > 4000) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({
          error: "Edited message exceeds maximum encrypted storage length",
        }),
      );
    }
    return;
  }

  let connection;
  try {
    connection = await getConnection();

    const checkRes = await connection.execute(
      `SELECT CHAT_ID, SENDER_ID, DELETED_FOR_ALL, MESSAGE_TEXT, IS_FORWARDED
       FROM MESSAGE
       WHERE MESSAGE_ID = :messageId
       FOR UPDATE`,
      { messageId: Number(messageId) },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const row = checkRes.rows?.[0];
    if (!row || row.DELETED_FOR_ALL === "Y") {
      if (!res.headersSent) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "Message not found" }));
      }
      return;
    }

    if (isSystemNotice(row.MESSAGE_TEXT)) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({ error: "System notices cannot be edited" }),
        );
      }
      return;
    }

    if (Number(row.SENDER_ID) !== Number(userId)) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({ error: "You can only edit your own messages" }),
        );
      }
      return;
    }

    const recipients = await loadAudience(
      connection,
      "MESSAGE",
      Number(messageId),
      row.CHAT_ID,
    );
    const mentionMembers =
      row.IS_FORWARDED !== "Y" && trimmedText.includes("@")
        ? await loadMentionMembers(connection, row.CHAT_ID, userId)
        : [];
    const mentions = findGroupMentions(trimmedText, mentionMembers, userId);
    let previousRecipients = new Set();
    if (mentions.ranges.length) {
      const previous = decodeChatMessage(row.MESSAGE_TEXT);
      // only count mentions that were actually tagged in the previous version
      for (const [start, end, target] of previous.ranges) {
        if (Number.isSafeInteger(target)) {
          previousRecipients.add(target);
          continue;
        }
        const tag =
          target === "admin" ? "@admin" : previous.text.slice(start, end);
        const oldMention = findGroupMentions(tag, mentionMembers, userId);
        oldMention.recipientIds.forEach((id) => previousRecipients.add(id));
      }
      encryptedText = encodeMentionedMessage(trimmedText, mentions.ranges);
      if (Buffer.byteLength(encryptedText, "utf8") > 4000) {
        res.writeHead(400);
        return res.end(
          JSON.stringify({
            error: "Message with mentions exceeds maximum storage length",
          }),
        );
      }
    }

    await connection.execute(
      `UPDATE MESSAGE
       SET MESSAGE_TEXT = :messageText,
           IS_EDITED = 'Y',
           EDITED_AT = CURRENT_TIMESTAMP
       WHERE MESSAGE_ID = :messageId`,
      { messageText: encryptedText, messageId: Number(messageId) },
    );

    await connection.commit();

    const editedAt = new Date().toISOString();
    const payload = {
      messageId: Number(messageId),
      chatId: Number(row.CHAT_ID),
      messageText: trimmedText,
      mentionRanges: mentions.ranges,
      isEdited: "Y",
      editedAt,
    };

    try {
      const io = getIO();
      postRoom(io, row.CHAT_ID, recipients).emit("message_edited", payload);
    } catch {}

    if (!res.headersSent) {
      res.writeHead(200);
      res.end(JSON.stringify({ data: payload }));
    }

    const newRecipients = [...mentions.recipientIds].filter(
      (id) =>
        !previousRecipients.has(id) && (!recipients || recipients.includes(id)),
    );
    if (newRecipients.length) {
      const sender = mentionMembers.find(
        ({ USER_ID }) => Number(USER_ID) === Number(userId),
      );
      const senderLabel =
        sender?.FULL_NAME || sender?.USERNAME || "A group member";
      const notification = mentionNotification(senderLabel, trimmedText);
      for (const recipientId of newRecipients) {
        createAndSendNotification(null, null, {
          userId: recipientId,
          ...notification,
          chatId: Number(row.CHAT_ID),
        }).catch((error) =>
          console.warn("Edit mention notification error:", error.message),
        );
      }
    }
  } catch (err) {
    console.error("Edit Message Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch {}
    }
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to edit message" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// POST /api/messages/:messageId/star - Toggle star/unstar for the current user
export async function handleToggleStarMessage(req, res, messageId) {
  const userId = req.user?.userId;

  let connection;
  try {
    connection = await getConnection();

    const msgRes = await connection.execute(
      `SELECT m.CHAT_ID
       FROM MESSAGE m
       JOIN CHAT_MEMBER cm ON cm.CHAT_ID = m.CHAT_ID AND cm.USER_ID = :userId
         AND cm.LEFT_AT IS NULL
       WHERE m.MESSAGE_ID = :messageId AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID")} AND NVL(m.DELETED_FOR_ALL, 'N') = 'N'`,
      { messageId: Number(messageId), userId: Number(userId) },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const msgRow = msgRes.rows?.[0];
    if (!msgRow) {
      if (!res.headersSent) {
        res.writeHead(404);
        return res.end(
          JSON.stringify({ error: "Message not found or access denied" }),
        );
      }
      return;
    }

    const existingRes = await connection.execute(
      `SELECT STAR_ID FROM STARRED_MESSAGE
       WHERE USER_ID = :userId AND MESSAGE_ID = :messageId`,
      { userId: Number(userId), messageId: Number(messageId) },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    let starred = false;
    if (existingRes.rows && existingRes.rows.length > 0) {
      await connection.execute(
        `DELETE FROM STARRED_MESSAGE
         WHERE USER_ID = :userId AND MESSAGE_ID = :messageId`,
        { userId: Number(userId), messageId: Number(messageId) },
      );
      starred = false;
    } else {
      await connection.execute(
        `INSERT INTO STARRED_MESSAGE (USER_ID, MESSAGE_ID, CHAT_ID)
         VALUES (:userId, :messageId, :chatId)`,
        {
          userId: Number(userId),
          messageId: Number(messageId),
          chatId: Number(msgRow.CHAT_ID),
        },
      );
      starred = true;
    }

    await connection.commit();

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          messageId: Number(messageId),
          chatId: Number(msgRow.CHAT_ID),
          starred,
        }),
      );
    }
  } catch (err) {
    console.error("Toggle Star Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch {}
    }
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to star message" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// DELETE /api/messages/:messageId?mode=me|everyone - Delete message
export async function handleDeleteMessage(req, res, messageId) {
  const userId = Number(req.user?.userId);
  const targetMessageId = Number(messageId);
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const mode = String(
    req.body?.mode || parsedUrl.searchParams.get("mode") || "me",
  ).toLowerCase();

  if (!targetMessageId || !userId) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "Invalid message or user ID" }));
    }
    return;
  }

  if (mode !== "me" && mode !== "everyone") {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({ error: "Delete mode must be 'me' or 'everyone'" }),
      );
    }
    return;
  }

  let connection;
  try {
    connection = await getConnection();

    const msgRes = await connection.execute(
      `SELECT m.MESSAGE_ID, m.CHAT_ID, m.SENDER_ID, m.DELETED_FOR_ALL
       FROM MESSAGE m
       JOIN CHAT_MEMBER cm
         ON cm.CHAT_ID = m.CHAT_ID AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
       WHERE m.MESSAGE_ID = :messageId AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID")}`,
      { messageId: targetMessageId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const msg = msgRes.rows?.[0];
    if (!msg) {
      if (!res.headersSent) {
        res.writeHead(404);
        return res.end(
          JSON.stringify({ error: "Message not found or access denied" }),
        );
      }
      return;
    }

    const chatId = Number(msg.CHAT_ID);

    if (mode === "me") {
      await connection.execute(
        `MERGE INTO MESSAGE_DELETE target
         USING (SELECT :messageId AS MESSAGE_ID, :userId AS USER_ID FROM DUAL) src
         ON (target.MESSAGE_ID = src.MESSAGE_ID AND target.USER_ID = src.USER_ID)
         WHEN NOT MATCHED THEN
           INSERT (MESSAGE_ID, USER_ID) VALUES (src.MESSAGE_ID, src.USER_ID)`,
        { messageId: targetMessageId, userId },
      );

      await connection.execute(
        `DELETE FROM STARRED_MESSAGE
         WHERE MESSAGE_ID = :messageId AND USER_ID = :userId`,
        { messageId: targetMessageId, userId },
      );

      await connection.commit();

      if (!res.headersSent) {
        res.writeHead(200);
        return res.end(
          JSON.stringify({
            success: true,
            mode: "me",
            messageId: targetMessageId,
            chatId,
          }),
        );
      }
      return;
    }

    // mode === "everyone": only the original sender can delete for everyone
    if (Number(msg.SENDER_ID) !== userId) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({
            error: "You can only delete your own messages for everyone",
          }),
        );
      }
      return;
    }

    // 1. Fetch & decrypt attachment paths before deleting rows
    const attRes = await connection.execute(
      `SELECT FILE_PATH FROM ATTACHMENT WHERE MESSAGE_ID = :messageId`,
      { messageId: targetMessageId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const filePaths = (attRes.rows || [])
      .map((row) => decryptText(row.FILE_PATH))
      .filter(Boolean);

    // 2. Delete assets from Cloudinary
    if (filePaths.length > 0) {
      await destroyCloudinaryAssets(filePaths);
    }

    // 3. Delete attachment, star & reaction records, and mark message DELETED_FOR_ALL = 'Y'
    await connection.execute(
      `DELETE FROM ATTACHMENT WHERE MESSAGE_ID = :messageId`,
      { messageId: targetMessageId },
    );

    await connection.execute(
      `DELETE FROM STARRED_MESSAGE WHERE MESSAGE_ID = :messageId`,
      { messageId: targetMessageId },
    );

    await connection.execute(
      `DELETE FROM MESSAGE_REACTION WHERE MESSAGE_ID = :messageId`,
      { messageId: targetMessageId },
    );

    await connection.execute(
      `UPDATE MESSAGE
       SET MESSAGE_TEXT = NULL,
           MESSAGE_TYPE = 'TEXT',
           DELETED_FOR_ALL = 'Y',
           EDITED_AT = CURRENT_TIMESTAMP
       WHERE MESSAGE_ID = :messageId`,
      { messageId: targetMessageId },
    );

    await connection.commit();

    // 4. Broadcast deletion to all participants in the chat room
    try {
      const io = getIO();
      postRoom(
        io,
        chatId,
        await loadAudience(connection, "MESSAGE", targetMessageId, chatId),
      ).emit("message_deleted", {
        chatId,
        messageId: targetMessageId,
        mode: "everyone",
      });
    } catch (socketErr) {
      console.warn("Socket delete broadcast warning:", socketErr.message);
    }

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          success: true,
          mode: "everyone",
          messageId: targetMessageId,
          chatId,
        }),
      );
    }
  } catch (err) {
    console.error("Delete Message Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch {}
    }
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to delete message" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}
