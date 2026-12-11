import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { createAndSendNotification } from "../services/notification.service.js";
import { getIO, getUserSockets } from "../socket/socket.js";

// Send a new message & update CHAT.LAST_MESSAGE_ID + Emit Socket Event & Notification
export async function handleSendMessage(req, res) {
  const senderId = req.user?.userId;
  const {
    chatId,
    messageText = null,
    messageType = "TEXT",
    replyTo = null,
    attachments = [],
  } = req.body || {};

  if (!chatId) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "chatId is required" }));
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

  let connection;
  try {
    connection = await getConnection();

    // 1. Verify user is a member of the chat
    const memberCheckSql = `
      SELECT 1 FROM CHAT_MEMBER 
      WHERE CHAT_ID = :chatId AND USER_ID = :senderId
    `;
    const memberResult = await connection.execute(memberCheckSql, {
      chatId,
      senderId,
    });

    if (memberResult.rows.length === 0) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({ error: "You are not a member of this chat" }),
        );
      }
      return;
    }

    // Fetch Sender Info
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

    // 2. Insert Message
    const insertMessageSql = `
      INSERT INTO MESSAGE (CHAT_ID, SENDER_ID, MESSAGE_TEXT, MESSAGE_TYPE, REPLY_TO)
      VALUES (:chatId, :senderId, :messageText, :messageType, :replyTo)
      RETURNING MESSAGE_ID INTO :messageId
    `;

    const messageBindVars = {
      chatId,
      senderId,
      messageText,
      messageType,
      replyTo,
      messageId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
    };

    const messageResult = await connection.execute(
      insertMessageSql,
      messageBindVars,
    );
    const newMessageId = messageResult.outBinds.messageId[0];

    // 3. Insert Attachments if provided
    const insertedAttachments = [];
    if (attachments && attachments.length > 0) {
      const insertAttachmentSql = `
        INSERT INTO ATTACHMENT (MESSAGE_ID, FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE)
        VALUES (:messageId, :fileName, :filePath, :fileType, :fileSize)
        RETURNING ATTACHMENT_ID INTO :attId
      `;

      for (const att of attachments) {
        const filePath = att.url || att.filePath;
        const attBindVars = {
          messageId: newMessageId,
          fileName: att.fileName || null,
          filePath: filePath,
          fileType: att.fileType || null,
          fileSize: att.fileSize || null,
          attId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        };
        const attRes = await connection.execute(
          insertAttachmentSql,
          attBindVars,
        );
        insertedAttachments.push({
          ATTACHMENT_ID: attRes.outBinds.attId[0],
          MESSAGE_ID: newMessageId,
          FILE_NAME: att.fileName || null,
          URL: filePath,
          FILE_TYPE: att.fileType || null,
          FILE_SIZE: att.fileSize || null,
        });
      }
    }

    // 4. Update LAST_MESSAGE_ID in CHAT table
    await connection.execute(
      `UPDATE CHAT SET LAST_MESSAGE_ID = :newMessageId WHERE CHAT_ID = :chatId`,
      { newMessageId, chatId },
    );

    // 5. Create Initial SENT status entry for sender
    await connection.execute(
      `INSERT INTO MESSAGE_STATUS (MESSAGE_ID, USER_ID, STATUS)
       VALUES (:newMessageId, :senderId, 'SENT')`,
      { newMessageId, senderId },
    );

    await connection.commit();

    const sentAt = new Date().toISOString();

    const messagePayload = {
      MESSAGE_ID: newMessageId,
      CHAT_ID: Number(chatId),
      SENDER_ID: senderId,
      SENDER_USERNAME: senderInfo.USERNAME,
      SENDER_FULL_NAME: senderInfo.FULL_NAME,
      SENDER_PROFILE_PICTURE: senderInfo.PROFILE_PICTURE,
      MESSAGE_TEXT: messageText,
      MESSAGE_TYPE: messageType,
      REPLY_TO: replyTo,
      IS_EDITED: "N",
      SENT_AT: sentAt,
      ATTACHMENTS: insertedAttachments,
    };

    // 6. Broadcast message via Socket.IO to the room
    let io = null;
    try {
      io = getIO();
      io.to(`chat_${chatId}`).emit("receive_message", messagePayload);
    } catch (socketErr) {
      console.warn("Socket broadcast warning:", socketErr.message);
    }

    // 7. Dispatch in-app + OS push notifications to other chat members
    try {
      const recipientsRes = await connection.execute(
        `SELECT cm.USER_ID, c.CHAT_TYPE, c.TITLE
         FROM CHAT_MEMBER cm
         JOIN CHAT c ON cm.CHAT_ID = c.CHAT_ID
         WHERE cm.CHAT_ID = :chatId
           AND cm.USER_ID <> :senderId
           AND cm.LEFT_AT IS NULL`,
        { chatId: Number(chatId), senderId: Number(senderId) },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );

      const senderLabel =
        senderInfo.FULL_NAME || senderInfo.USERNAME || "New Message";
      const previewBody =
        messageText?.trim() ||
        (insertedAttachments.length > 0
          ? `Sent ${insertedAttachments[0].FILE_NAME || "an attachment"}`
          : "Sent a message");

      const userSockets = getUserSockets();

      for (const row of recipientsRes.rows || []) {
        const notifTitle =
          row.CHAT_TYPE === "GROUP" && row.TITLE
            ? `${senderLabel} • ${row.TITLE}`
            : senderLabel;

        createAndSendNotification(io, userSockets, {
          userId: row.USER_ID,
          type: "MESSAGE",
          title: notifTitle,
          body: previewBody,
          chatId: Number(chatId),
        }).catch((nErr) =>
          console.warn("Recipient notification error:", nErr.message),
        );
      }
    } catch (notifErr) {
      console.warn("Notification dispatch warning:", notifErr.message);
    }

    if (!res.headersSent) {
      res.writeHead(201);
      return res.end(
        JSON.stringify({
          message: "Message sent successfully",
          data: messagePayload,
        }),
      );
    }
  } catch (err) {
    console.error("Send Message Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch (rErr) {}
    }
    if (!res.headersSent) {
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to send message" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {}
    }
  }
}

// Fetch message history with cursor pagination (beforeId / afterId) & attachments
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
      WHERE CHAT_ID = :chatId AND USER_ID = :userId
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
    let filterClause = `m.CHAT_ID = :chatId AND m.DELETED_FOR_ALL = 'N'`;
    let paginationClause = `OFFSET :offset ROWS FETCH NEXT :fetchLimit ROWS ONLY`;
    const binds = { chatId, fetchLimit };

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
          m.CHAT_ID,
          m.SENDER_ID,
          u.USERNAME AS SENDER_USERNAME,
          u.FULL_NAME AS SENDER_FULL_NAME,
          u.PROFILE_PICTURE AS SENDER_PROFILE_PICTURE,
          m.MESSAGE_TEXT,
          m.MESSAGE_TYPE,
          m.REPLY_TO,
          m.IS_EDITED,
          m.SENT_AT
        FROM MESSAGE m
        JOIN USERS u ON m.SENDER_ID = u.USER_ID
        WHERE ${filterClause}
        ORDER BY m.SENT_AT DESC, m.MESSAGE_ID DESC
        ${paginationClause}
      )
      ORDER BY SENT_AT ASC, MESSAGE_ID ASC
    `;

    const messageResult = await connection.execute(messageSql, binds, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    });

    let messages = messageResult.rows || [];
    const hasMore = !afterId && messages.length > limit;

    if (messages.length > limit) {
      messages = messages.slice(messages.length - limit);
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
        FROM ATTACHMENT
        WHERE MESSAGE_ID IN (${messageIds.map((_, i) => `:id${i}`).join(",")})
      `;

      const attachmentBinds = {};
      messageIds.forEach((id, index) => {
        attachmentBinds[`id${index}`] = id;
      });

      const attachmentResult = await connection.execute(
        attachmentSql,
        attachmentBinds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );

      const attachmentMap = {};
      attachmentResult.rows.forEach((att) => {
        if (!attachmentMap[att.MESSAGE_ID]) {
          attachmentMap[att.MESSAGE_ID] = [];
        }
        attachmentMap[att.MESSAGE_ID].push(att);
      });

      messages.forEach((m) => {
        m.ATTACHMENTS = attachmentMap[m.MESSAGE_ID] || [];
      });
    }

    const oldestMessageId =
      messages.length > 0 ? messages[0].MESSAGE_ID : null;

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
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to retrieve messages" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {}
    }
  }
}