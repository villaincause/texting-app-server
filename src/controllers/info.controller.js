import {
  audienceFilter,
  loadAudience,
  postRoom,
  resolveAudience,
  respondRoleError,
  saveAudience,
} from "../utils/groupRoles.js";
import { markDatabaseError } from "../utils/database-error.js";
import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import {
  dispatchGroupNotifications,
  saveGroupNotifications,
} from "../services/notification.service.js";
import { getIO, notifyChatListChanged } from "../socket/socket.js";
import { encryptText } from "../utils/encryption.js";
import { fitGroupTimelineMessage } from "../utils/group-timeline.js";

// Helper function to check user role in a chat
async function getUserRole(connection, chatId, userId) {
  const sql = `SELECT ROLE FROM CHAT_MEMBER
    WHERE CHAT_ID = :chatId AND USER_ID = :userId AND LEFT_AT IS NULL`;
  const result = await connection.execute(
    sql,
    { chatId, userId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  return result.rows.length > 0 ? result.rows[0].ROLE : null;
}

// Safely fit any MIME type within Oracle VARCHAR2(50/150) limits
function normalizeDbFileType(rawType, fileName = "") {
  const type = String(rawType || "")
    .trim()
    .toLowerCase();
  const name = String(fileName || "")
    .trim()
    .toLowerCase();

  if (type.includes("wordprocessingml") || name.endsWith(".docx")) {
    return "application/vnd.ms-word";
  }
  if (type.includes("spreadsheetml") || name.endsWith(".xlsx")) {
    return "application/vnd.ms-excel";
  }
  if (type.includes("presentationml") || name.endsWith(".pptx")) {
    return "application/vnd.ms-powerpoint";
  }
  if (!type) {
    return "application/octet-stream";
  }
  return type.slice(0, 50);
}

// Helper to insert a big announcement message into the group chat
export async function insertGroupAnnouncementMessage(
  connection,
  {
    chatId,
    senderId,
    messageText,
    attachments = [],
    type = "ANNOUNCEMENT",
    recipients = null,
  },
) {
  const senderRes = await connection.execute(
    `SELECT USERNAME, FULL_NAME, PROFILE_PICTURE FROM USERS WHERE USER_ID = :senderId`,
    { senderId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  const senderInfo = senderRes.rows[0] || {};

  const { text, encrypted } = fitGroupTimelineMessage(messageText, encryptText);
  let messageType = type;
  let newMessageId;

  try {
    const msgRes = await connection.execute(
      `INSERT INTO MESSAGE (CHAT_ID, SENDER_ID, MESSAGE_TEXT, MESSAGE_TYPE, REPLY_TO)
       VALUES (:chatId, :senderId, :messageText, :messageType, NULL)
       RETURNING MESSAGE_ID INTO :messageId`,
      {
        chatId,
        senderId,
        messageText: encrypted,
        messageType,
        messageId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
      },
      { autoCommit: false },
    );
    newMessageId = msgRes.outBinds.messageId[0];
  } catch (err) {
    // Fallback to 'TEXT' if the database has a strict CHECK constraint on MESSAGE_TYPE
    if (messageType === "ANNOUNCEMENT" && err.errorNum === 2290) {
      messageType = "TEXT";
      const fallbackRes = await connection.execute(
        `INSERT INTO MESSAGE (CHAT_ID, SENDER_ID, MESSAGE_TEXT, MESSAGE_TYPE, REPLY_TO)
         VALUES (:chatId, :senderId, :messageText, :messageType, NULL)
         RETURNING MESSAGE_ID INTO :messageId`,
        {
          chatId,
          senderId,
          messageText: encrypted,
          messageType,
          messageId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        },
        { autoCommit: false },
      );
      newMessageId = fallbackRes.outBinds.messageId[0];
    } else {
      throw err;
    }
  }

  const insertedAttachments = [];
  if (Array.isArray(attachments) && attachments.length > 0) {
    const insertAttachmentSql = `
      INSERT INTO ATTACHMENT (MESSAGE_ID, FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE)
      VALUES (:messageId, :fileName, :filePath, :fileType, :fileSize)
      RETURNING ATTACHMENT_ID INTO :attId
    `;

    for (const att of attachments) {
      const filePath = att.filePath || att.fileUrl || att.url || att.path || "";
      if (!filePath) continue;

      const fileName = att.fileName || att.name || "Attachment";
      const safeFileType = normalizeDbFileType(
        att.fileType || att.mimeType || att.type,
        fileName,
      );
      const fileSize = Number(att.fileSize || att.size || 0);
      const encryptedFilePath = encryptText(filePath);

      const attRes = await connection.execute(
        insertAttachmentSql,
        {
          messageId: newMessageId,
          fileName,
          filePath: encryptedFilePath,
          fileType: safeFileType,
          fileSize,
          attId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        },
        { autoCommit: false },
      );

      insertedAttachments.push({
        ATTACHMENT_ID: attRes.outBinds.attId[0],
        MESSAGE_ID: newMessageId,
        FILE_NAME: fileName,
        URL: filePath,
        FILE_TYPE: safeFileType,
        FILE_SIZE: fileSize,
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

  return {
    MESSAGE_ID: newMessageId,
    CHAT_ID: Number(chatId),
    SENDER_ID: senderId,
    SENDER_USERNAME: senderInfo.USERNAME,
    SENDER_FULL_NAME: senderInfo.FULL_NAME,
    SENDER_PROFILE_PICTURE: senderInfo.PROFILE_PICTURE,
    MESSAGE_TEXT: text,
    MESSAGE_TYPE: messageType,
    REPLY_TO: null,
    IS_EDITED: "N",
    SENT_AT: new Date().toISOString(),
    ATTACHMENTS: insertedAttachments,
  };
}

// ---------------------------------------------------------
// NOTICES
// ---------------------------------------------------------

export async function handleGetNotices(req, res, chatId) {
  const userId = req.user?.userId || req.userId;
  let connection;
  try {
    connection = await getConnection();
    const sql = `
      SELECT n.NOTICE_ID, n.CHAT_ID, n.TITLE, n.CONTENT, n.CREATED_AT, u.FULL_NAME AS CREATED_BY_NAME,
             na.ATTACHMENT_ID, na.FILE_NAME, na.FILE_PATH, na.FILE_TYPE, na.FILE_SIZE
      FROM NOTICE n
      JOIN USERS u ON n.CREATED_BY = u.USER_ID
      LEFT JOIN NOTICE_ATTACHMENT na ON n.NOTICE_ID = na.NOTICE_ID
      WHERE n.CHAT_ID = :chatId
        AND ${audienceFilter("NOTICE", "n.NOTICE_ID")}
        AND EXISTS (SELECT 1 FROM CHAT_MEMBER cm WHERE cm.CHAT_ID = n.CHAT_ID
          AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL)
      ORDER BY n.CREATED_AT DESC
    `;
    const result = await connection.execute(
      sql,
      { chatId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const noticesMap = new Map();
    for (const row of result.rows) {
      if (!noticesMap.has(row.NOTICE_ID)) {
        noticesMap.set(row.NOTICE_ID, {
          noticeId: row.NOTICE_ID,
          title: row.TITLE,
          content: row.CONTENT,
          createdAt: row.CREATED_AT,
          createdBy: row.CREATED_BY_NAME,
          attachments: [],
        });
      }
      if (row.ATTACHMENT_ID) {
        noticesMap.get(row.NOTICE_ID).attachments.push({
          attachmentId: row.ATTACHMENT_ID,
          fileName: row.FILE_NAME,
          filePath: row.FILE_PATH,
          fileUrl: row.FILE_PATH,
          fileType: row.FILE_TYPE,
          fileSize: row.FILE_SIZE,
        });
      }
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ notices: Array.from(noticesMap.values()) }),
    );
  } catch (err) {
    console.error("Fetch Notices Error:", err);
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to fetch notices" }));
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {}
    }
  }
}

// creates notice
export async function handleCreateNotice(req, res, chatId) {
  const userId = req.user?.userId || req.userId;
  const { title, content, attachments, roleId } = req.body || {};

  if (!title || !content) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Title and content are required" }));
  }

  let connection;
  try {
    connection = await getConnection();
    const role = await getUserRole(connection, chatId, userId);
    if (role !== "ADMIN" && role !== "OWNER") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "Only admins or owners can create notices" }),
      );
    }

    const recipients = await resolveAudience(
      connection,
      chatId,
      userId,
      roleId,
    );
    const insertNoticeSql = `
      INSERT INTO NOTICE (CHAT_ID, CREATED_BY, TITLE, CONTENT)
      VALUES (:chatId, :userId, :title, :content)
      RETURNING NOTICE_ID INTO :noticeId
    `;
    const noticeResult = await connection.execute(
      insertNoticeSql,
      {
        chatId,
        userId,
        title,
        content,
        noticeId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
      },
      { autoCommit: false },
    );

    const noticeId = noticeResult.outBinds.noticeId[0];
    await saveAudience(connection, chatId, "NOTICE", noticeId, recipients);

    if (attachments && Array.isArray(attachments) && attachments.length > 0) {
      const insertAttSql = `
        INSERT INTO NOTICE_ATTACHMENT (NOTICE_ID, FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE)
        VALUES (:noticeId, :fileName, :filePath, :fileType, :fileSize)
      `;
      for (const att of attachments) {
        const filePath =
          att.filePath || att.fileUrl || att.url || att.path || "";
        if (!filePath) continue;
        const fileName = att.fileName || att.name || "Notice Attachment";
        await connection.execute(
          insertAttSql,
          {
            noticeId,
            fileName,
            filePath,
            fileType: normalizeDbFileType(
              att.fileType || att.mimeType || att.type,
              fileName,
            ),
            fileSize: Number(att.fileSize || att.size || 0),
          },
          { autoCommit: false },
        );
      }
    }

    // Also post a big announcement message into the group chat
    const formattedText = `📢 NOTICE: ${title.trim()}\n\n${content.trim()}`;
    const messagePayload = await insertGroupAnnouncementMessage(connection, {
      chatId,
      senderId: userId,
      messageText: formattedText,
      recipients,
      attachments: attachments || [],
    });

    const notifications = await saveGroupNotifications(connection, {
      chatId,
      type: "NOTICE",
      recipients,
      noticeId,
      body: title.trim() + " — " + content.trim().slice(0, 120),
    });

    await connection.commit();

    // Broadcast live message & pinned banner refresh
    try {
      const io = getIO();
      postRoom(io, chatId, recipients).emit("receive_message", messagePayload);
      await notifyChatListChanged(connection, chatId);
      postRoom(io, chatId, recipients).emit("group_pinned_update", {
        chatId: Number(chatId),
        type: "NOTICE",
        id: noticeId,
        title: title.trim(),
      });
    } catch (socketErr) {
      console.warn("Notice socket broadcast warning:", socketErr.message);
    }

    dispatchGroupNotifications(notifications);

    res.writeHead(201, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        message: "Notice created successfully",
        noticeId,
        chatMessage: messagePayload,
      }),
    );
  } catch (err) {
    if (respondRoleError(res, err)) return;
    console.error("Create Notice Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch (e) {}
    }
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to create notice" }));
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {}
    }
  }
}

// ---------------------------------------------------------
// ASSIGNMENTS & SUBMISSIONS
// ---------------------------------------------------------

export async function handleGetAssignments(req, res, chatId) {
  const userId = req.user?.userId || req.userId;
  let connection;
  try {
    connection = await getConnection();
    const sql = `
      SELECT a.ASSIGNMENT_ID, a.TITLE, a.DESCRIPTION, a.DUE_DATE, a.IS_LOCKED, a.CREATED_AT,
             s.SUBMISSION_ID, s.FILE_URL, s.FILE_NAME, s.SUBMITTED_AT, s.NOTE,
             aa.ATTACHMENT_ID, aa.FILE_NAME AS ATT_FILE_NAME, aa.FILE_PATH AS ATT_FILE_PATH,
             aa.FILE_TYPE AS ATT_FILE_TYPE, aa.FILE_SIZE AS ATT_FILE_SIZE
      FROM ASSIGNMENT a
      LEFT JOIN ASSIGNMENT_SUBMISSION s ON a.ASSIGNMENT_ID = s.ASSIGNMENT_ID AND s.USER_ID = :userId
      LEFT JOIN ASSIGNMENT_ATTACHMENT aa ON a.ASSIGNMENT_ID = aa.ASSIGNMENT_ID
      WHERE a.CHAT_ID = :chatId
        AND ${audienceFilter("ASSIGNMENT", "a.ASSIGNMENT_ID")}
        AND EXISTS (SELECT 1 FROM CHAT_MEMBER cm WHERE cm.CHAT_ID = a.CHAT_ID
          AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL)
      ORDER BY a.CREATED_AT DESC, aa.ATTACHMENT_ID ASC
    `;
    const result = await connection.execute(
      sql,
      { chatId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const assignmentsMap = new Map();
    for (const row of result.rows) {
      if (!assignmentsMap.has(row.ASSIGNMENT_ID)) {
        assignmentsMap.set(row.ASSIGNMENT_ID, {
          assignmentId: row.ASSIGNMENT_ID,
          title: row.TITLE,
          description: row.DESCRIPTION,
          dueDate: row.DUE_DATE,
          isLocked: row.IS_LOCKED === "Y",
          createdAt: row.CREATED_AT,
          attachments: [],
          userSubmission: row.SUBMISSION_ID
            ? {
                submissionId: row.SUBMISSION_ID,
                fileUrl: row.FILE_URL,
                filePath: row.FILE_URL,
                fileName: row.FILE_NAME,
                submittedAt: row.SUBMITTED_AT,
                note: row.NOTE,
              }
            : null,
        });
      }

      if (row.ATTACHMENT_ID) {
        assignmentsMap.get(row.ASSIGNMENT_ID).attachments.push({
          attachmentId: row.ATTACHMENT_ID,
          fileName: row.ATT_FILE_NAME,
          filePath: row.ATT_FILE_PATH,
          fileUrl: row.ATT_FILE_PATH,
          fileType: row.ATT_FILE_TYPE,
          fileSize: row.ATT_FILE_SIZE,
        });
      }
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ assignments: Array.from(assignmentsMap.values()) }),
    );
  } catch (err) {
    console.error("Fetch Assignments Error:", err);
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to fetch assignments" }));
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {}
    }
  }
}

// creates assignment
export async function handleCreateAssignment(
  req,
  res,
  chatId,
  { legacyDueDate = false } = {},
) {
  const userId = req.user?.userId || req.userId;
  const { title, description, dueDate, attachments, roleId } = req.body || {};

  if (!title) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Title is required" }));
  }

  let connection;
  try {
    connection = await getConnection();
    const role = await getUserRole(connection, chatId, userId);
    if (role !== "ADMIN" && role !== "OWNER") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "Only admins or owners can create assignments",
        }),
      );
    }

    const recipients = await resolveAudience(
      connection,
      chatId,
      userId,
      roleId,
    );
    const parsedDueDate = dueDate
      ? new Date(dueDate)
      : legacyDueDate
        ? null
        : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const dueDateValue = legacyDueDate
      ? "TO_TIMESTAMP(:dueDate, 'YYYY-MM-DD HH24:MI:SS')"
      : ":dueDate";

    const sql = `
      INSERT INTO ASSIGNMENT (CHAT_ID, CREATED_BY, TITLE, DESCRIPTION, DUE_DATE)
      VALUES (:chatId, :userId, :title, :description, ${dueDateValue})
      RETURNING ASSIGNMENT_ID INTO :assignmentId
    `;

    const result = await connection.execute(
      sql,
      {
        chatId,
        userId,
        title,
        description: description || "",
        dueDate: legacyDueDate ? dueDate || null : parsedDueDate,
        assignmentId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
      },
      { autoCommit: false },
    );

    const assignmentId = result.outBinds.assignmentId[0];
    await saveAudience(
      connection,
      chatId,
      "ASSIGNMENT",
      assignmentId,
      recipients,
    );

    if (attachments && Array.isArray(attachments) && attachments.length > 0) {
      const insertAttSql = `
        INSERT INTO ASSIGNMENT_ATTACHMENT (ASSIGNMENT_ID, FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE)
        VALUES (:assignmentId, :fileName, :filePath, :fileType, :fileSize)
      `;
      for (const att of attachments) {
        const filePath =
          att.filePath || att.fileUrl || att.url || att.path || "";
        if (!filePath) continue;
        const fileName = att.fileName || att.name || "Assignment File";
        await connection.execute(
          insertAttSql,
          {
            assignmentId,
            fileName,
            filePath,
            fileType: normalizeDbFileType(
              att.fileType || att.mimeType || att.type,
              fileName,
            ),
            fileSize: Number(att.fileSize || att.size || 0),
          },
          { autoCommit: false },
        );
      }
    }

    // Also post a big assignment message (with any attached question files) into the group chat
    const formattedDue =
      parsedDueDate && !Number.isNaN(parsedDueDate.getTime())
        ? parsedDueDate.toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
          })
        : "";

    const formattedText = `📝 ASSIGNMENT: ${title.trim()}${
      formattedDue ? `\nDue: ${formattedDue}` : ""
    }${description?.trim() ? `\n\n${description.trim()}` : ""}`;

    const messagePayload = await insertGroupAnnouncementMessage(connection, {
      chatId,
      senderId: userId,
      messageText: formattedText,
      recipients,
      attachments: attachments || [],
    });

    const notifications = await saveGroupNotifications(connection, {
      chatId,
      type: "ASSIGNMENT",
      recipients,
      assignmentId,
      body: formattedDue
        ? `${title.trim()} (Due: ${formattedDue})`
        : title.trim(),
    });

    await connection.commit();

    // Broadcast live message & pinned banner refresh
    try {
      const io = getIO();
      postRoom(io, chatId, recipients).emit("receive_message", messagePayload);
      await notifyChatListChanged(connection, chatId);
      postRoom(io, chatId, recipients).emit("group_pinned_update", {
        chatId: Number(chatId),
        type: "ASSIGNMENT",
        id: assignmentId,
        title: title.trim(),
      });
    } catch (socketErr) {
      console.warn("Assignment socket broadcast warning:", socketErr.message);
    }

    dispatchGroupNotifications(notifications);

    res.writeHead(201, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        message: "Assignment created successfully",
        assignmentId,
        chatMessage: messagePayload,
      }),
    );
  } catch (err) {
    if (respondRoleError(res, err)) return;
    console.error("Create Assignment Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch (e) {}
    }
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to create assignment" }));
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {}
    }
  }
}

export async function handleSubmitAssignment(req, res, assignmentId) {
  const userId = req.user?.userId || req.userId;
  const body = req.body || {};

  const fileUrl = body.fileUrl || body.filePath || body.url || body.file;
  const fileName = body.fileName || body.name || "Submission";
  const fileType = normalizeDbFileType(
    body.fileType || body.mimeType || body.type,
    fileName,
  );
  const fileSize = Number(body.fileSize || body.size || 0);
  const note = body.note || "";

  if (!fileUrl) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ error: "fileUrl or filePath is required" }),
    );
  }

  let connection;
  try {
    connection = await getConnection();

    const checkLockSql = `SELECT a.IS_LOCKED, a.CHAT_ID, a.TITLE
      FROM ASSIGNMENT a
      JOIN CHAT_MEMBER cm ON cm.CHAT_ID = a.CHAT_ID
        AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
      WHERE a.ASSIGNMENT_ID = :assignmentId AND ${audienceFilter("ASSIGNMENT", "a.ASSIGNMENT_ID")}`;
    const lockRes = await connection.execute(
      checkLockSql,
      { assignmentId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    if (lockRes.rows.length === 0 || lockRes.rows[0].IS_LOCKED === "Y") {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "Assignment is locked or not found" }),
      );
    }

    const sql = `
      MERGE INTO ASSIGNMENT_SUBMISSION target
      USING (SELECT :assignmentId AS ASSIGNMENT_ID, :userId AS USER_ID FROM DUAL) src
      ON (target.ASSIGNMENT_ID = src.ASSIGNMENT_ID AND target.USER_ID = src.USER_ID)
      WHEN MATCHED THEN
        UPDATE SET 
          FILE_URL = :fileUrl,
          FILE_NAME = :fileName,
          FILE_TYPE = :fileType,
          FILE_SIZE = :fileSize,
          NOTE = :note,
          SUBMITTED_AT = CURRENT_TIMESTAMP
      WHEN NOT MATCHED THEN
        INSERT (ASSIGNMENT_ID, USER_ID, FILE_URL, FILE_NAME, FILE_TYPE, FILE_SIZE, NOTE)
        VALUES (:assignmentId, :userId, :fileUrl, :fileName, :fileType, :fileSize, :note)
    `;

    await connection.execute(
      sql,
      {
        assignmentId,
        userId,
        fileUrl,
        fileName,
        fileType,
        fileSize,
        note,
      },
      { autoCommit: false },
    );

    // keep submissions private while acknowledging them in the group timeline
    const assignment = lockRes.rows[0];
    const recipients = await loadAudience(
      connection,
      "ASSIGNMENT",
      Number(assignmentId),
      assignment.CHAT_ID,
    );
    const chatMessage = await insertGroupAnnouncementMessage(connection, {
      chatId: assignment.CHAT_ID,
      senderId: userId,
      messageText: `Submitted assignment: ${assignment.TITLE}`,
      type: "TEXT",
      recipients,
    });
    await connection.commit();
    try {
      postRoom(getIO(), assignment.CHAT_ID, recipients).emit(
        "receive_message",
        chatMessage,
      );
      await notifyChatListChanged(connection, assignment.CHAT_ID);
    } catch (error) {
      console.warn("Assignment submission broadcast failed:", error.message);
    }
    res.writeHead(201, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        message: "Assignment submitted successfully",
        chatMessage,
      }),
    );
  } catch (err) {
    console.error("Submit Assignment Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch (e) {}
    }
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to submit assignment" }));
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {}
    }
  }
}

// gets assignment submissions
export async function handleGetAssignmentSubmissions(req, res, assignmentId) {
  const userId = req.user?.userId || req.userId;
  let connection;
  try {
    connection = await getConnection();

    const authSql = `
      SELECT cm.ROLE
      FROM ASSIGNMENT a
      JOIN CHAT_MEMBER cm ON a.CHAT_ID = cm.CHAT_ID
      WHERE a.ASSIGNMENT_ID = :assignmentId AND cm.USER_ID = :userId
        AND cm.LEFT_AT IS NULL AND ${audienceFilter("ASSIGNMENT", "a.ASSIGNMENT_ID")}
    `;
    const authRes = await connection.execute(
      authSql,
      { assignmentId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    if (
      authRes.rows.length === 0 ||
      (authRes.rows[0].ROLE !== "ADMIN" && authRes.rows[0].ROLE !== "OWNER")
    ) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "Only admins or owners can view submissions" }),
      );
    }

    const sql = `
      SELECT s.SUBMISSION_ID, s.ASSIGNMENT_ID, s.USER_ID AS STUDENT_ID, 
             u.FULL_NAME AS STUDENT_NAME, u.USERNAME AS STUDENT_USERNAME,
             s.FILE_URL, s.FILE_NAME, s.FILE_TYPE, s.FILE_SIZE, s.NOTE, s.SUBMITTED_AT
      FROM ASSIGNMENT_SUBMISSION s
      JOIN USERS u ON s.USER_ID = u.USER_ID
      WHERE s.ASSIGNMENT_ID = :assignmentId
      ORDER BY s.SUBMITTED_AT DESC
    `;

    const result = await connection.execute(
      sql,
      { assignmentId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const submissions = result.rows.map((row) => ({
      submissionId: row.SUBMISSION_ID,
      assignmentId: row.ASSIGNMENT_ID,
      studentId: row.STUDENT_ID,
      studentName: row.STUDENT_NAME || row.STUDENT_USERNAME,
      fileUrl: row.FILE_URL,
      filePath: row.FILE_URL,
      fileName: row.FILE_NAME,
      fileType: row.FILE_TYPE,
      fileSize: row.FILE_SIZE,
      note: row.NOTE,
      submittedAt: row.SUBMITTED_AT,
    }));

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ submissions }));
  } catch (err) {
    console.error("Fetch Submissions Error:", err);
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ error: "Failed to fetch assignment submissions" }),
    );
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {}
    }
  }
}
