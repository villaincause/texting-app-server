import {
  audienceFilter,
  getMemberPermissions,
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
import {
  dispatchGroupNotifications,
  saveGroupNotifications,
} from "../services/notification.service.js";
import { getIO, notifyChatListChanged } from "../socket/socket.js";
import {
  destroyCloudinaryAssets,
  parseCloudinaryAsset,
} from "../utils/cloudinary.delete.js";
import { decryptText, encryptText } from "../utils/encryption.js";
import { fitGroupTimelineMessage } from "../utils/group-timeline.js";
import { getWorkTerm } from "../utils/groupTerminology.js";

// reads WORK vs STUDY group type for terminology labels
async function getGroupType(connection, chatId) {
  const result = await connection.execute(
    `SELECT GROUP_TYPE FROM GROUP_METADATA WHERE CHAT_ID = :chatId`,
    { chatId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  return result.rows[0]?.GROUP_TYPE || "STUDY";
}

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
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const rawLimit = parsedUrl.searchParams.get("limit");
  const rawOffset = parsedUrl.searchParams.get("offset");
  const rawItemId = parsedUrl.searchParams.get("itemId");

  const hasPagination = rawLimit !== null || rawOffset !== null;
  const parsedLimit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : 5;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 50)
    : 5;
  const parsedOffset = rawOffset !== null ? Number.parseInt(rawOffset, 10) : 0;
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;
  const itemId =
    rawItemId && /^\d+$/.test(rawItemId.trim())
      ? Number(rawItemId.trim())
      : null;

  let connection;
  try {
    connection = await getConnection();
    const baseWhere = `
      WHERE n.CHAT_ID = :chatId
        AND ${audienceFilter("NOTICE", "n.NOTICE_ID")}
        AND EXISTS (SELECT 1 FROM CHAT_MEMBER cm WHERE cm.CHAT_ID = n.CHAT_ID
          AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL)
        ${itemId !== null ? "AND n.NOTICE_ID = :itemId" : ""}
    `;
    const baseBinds =
      itemId !== null ? { chatId, userId, itemId } : { chatId, userId };

    let total = null;
    if (hasPagination && itemId === null) {
      const countRes = await connection.execute(
        `SELECT COUNT(*) AS TOTAL FROM NOTICE n ${baseWhere}`,
        baseBinds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );
      total = Number(countRes.rows[0]?.TOTAL || 0);
    }

    const sql =
      hasPagination && itemId === null
        ? `
          SELECT pn.NOTICE_ID, pn.CHAT_ID, pn.TITLE, pn.CONTENT, pn.CREATED_AT, pn.CREATED_BY_NAME,
                 na.ATTACHMENT_ID, na.FILE_NAME, na.FILE_PATH, na.FILE_TYPE, na.FILE_SIZE
          FROM (
            SELECT n.NOTICE_ID, n.CHAT_ID, n.TITLE, n.CONTENT, n.CREATED_AT, u.FULL_NAME AS CREATED_BY_NAME
            FROM NOTICE n
            JOIN USERS u ON n.CREATED_BY = u.USER_ID
            ${baseWhere}
            ORDER BY n.CREATED_AT DESC, n.NOTICE_ID DESC
            OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY
          ) pn
          LEFT JOIN NOTICE_ATTACHMENT na ON pn.NOTICE_ID = na.NOTICE_ID
          ORDER BY pn.CREATED_AT DESC, pn.NOTICE_ID DESC, na.ATTACHMENT_ID ASC
        `
        : `
          SELECT n.NOTICE_ID, n.CHAT_ID, n.TITLE, n.CONTENT, n.CREATED_AT, u.FULL_NAME AS CREATED_BY_NAME,
                 na.ATTACHMENT_ID, na.FILE_NAME, na.FILE_PATH, na.FILE_TYPE, na.FILE_SIZE
          FROM NOTICE n
          JOIN USERS u ON n.CREATED_BY = u.USER_ID
          LEFT JOIN NOTICE_ATTACHMENT na ON n.NOTICE_ID = na.NOTICE_ID
          ${baseWhere}
          ORDER BY n.CREATED_AT DESC, n.NOTICE_ID DESC, na.ATTACHMENT_ID ASC
        `;

    const queryBinds =
      hasPagination && itemId === null
        ? { ...baseBinds, offset, limit }
        : baseBinds;

    const result = await connection.execute(sql, queryBinds, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    });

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

    const notices = Array.from(noticesMap.values());
    const effectiveTotal = total !== null ? total : notices.length;
    const hasMore =
      hasPagination && itemId === null
        ? offset + notices.length < effectiveTotal
        : false;

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        notices,
        total: effectiveTotal,
        hasMore,
        limit: hasPagination && itemId === null ? limit : notices.length,
        offset: hasPagination && itemId === null ? offset : 0,
      }),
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
    if (role !== "ADMIN") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "Only admins can create notices" }),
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

const VALID_SUBMISSION_VISIBILITIES = new Set([
  "CREATOR_ONLY",
  "SELECTED_ROLES",
  "ROLE_DEFAULT",
]);
const DECRYPT_FAILURE_SENTINEL = "[Encrypted content unavailable]";

// evaluates whether a member can view submissions under assignment visibility rules
export function evaluateSubmissionVisibility({
  visibility,
  createdBy,
  userId,
  memberRole,
  canViewSubmissionsPerm = false,
  viewerRoleIds = [],
  memberRoleIds = [],
}) {
  if (createdBy != null && Number(createdBy) === Number(userId)) return true;
  const mode = VALID_SUBMISSION_VISIBILITIES.has(visibility)
    ? visibility
    : "ROLE_DEFAULT";
  if (mode === "CREATOR_ONLY") return false;
  if (memberRole === "ADMIN") return true;
  if (mode === "SELECTED_ROLES") {
    if (!viewerRoleIds.length || !memberRoleIds.length) return false;
    const allowed = new Set(viewerRoleIds.map(Number));
    return memberRoleIds.some((id) => allowed.has(Number(id)));
  }
  return Boolean(canViewSubmissionsPerm);
}

// loads all custom role ids assigned to a member in a group
async function loadMemberRoleIds(connection, chatId, userId) {
  const { rows } = await connection.execute(
    `SELECT ROLE_ID FROM CHAT_MEMBER_ROLE WHERE CHAT_ID = :chatId AND USER_ID = :userId`,
    { chatId, userId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  return rows.map((r) => Number(r.ROLE_ID));
}

// loads viewer role ids grouped by assignment id
async function loadViewerRoleIdsMap(connection, assignmentIds) {
  const map = new Map();
  if (!assignmentIds.length) return map;
  const binds = {};
  const placeholders = assignmentIds.map((id, i) => {
    const key = `a${i}`;
    binds[key] = Number(id);
    return `:${key}`;
  });
  const { rows } = await connection.execute(
    `SELECT ASSIGNMENT_ID, ROLE_ID FROM ASSIGNMENT_SUBMISSION_VIEWER
     WHERE ASSIGNMENT_ID IN (${placeholders.join(", ")})`,
    binds,
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  for (const row of rows) {
    const aid = Number(row.ASSIGNMENT_ID);
    if (!map.has(aid)) map.set(aid, []);
    map.get(aid).push(Number(row.ROLE_ID));
  }
  return map;
}

// loads total submission counts grouped by assignment id
async function loadSubmissionCountMap(connection, assignmentIds) {
  const map = new Map();
  if (!assignmentIds.length) return map;
  const binds = {};
  const placeholders = assignmentIds.map((id, i) => {
    const key = `a${i}`;
    binds[key] = Number(id);
    return `:${key}`;
  });
  const { rows } = await connection.execute(
    `SELECT ASSIGNMENT_ID, COUNT(*) AS CNT FROM ASSIGNMENT_SUBMISSION
     WHERE ASSIGNMENT_ID IN (${placeholders.join(", ")})
     GROUP BY ASSIGNMENT_ID`,
    binds,
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  for (const row of rows) {
    map.set(Number(row.ASSIGNMENT_ID), Number(row.CNT));
  }
  return map;
}

// shared db-backed check for whether a user may view submissions for an assignment
export async function canViewAssignmentSubmissions(
  connection,
  { chatId, assignmentId, userId, memberRole, createdBy, submissionVisibility },
) {
  if (createdBy != null && Number(createdBy) === Number(userId)) return true;
  const mode = VALID_SUBMISSION_VISIBILITIES.has(submissionVisibility)
    ? submissionVisibility
    : "ROLE_DEFAULT";
  if (mode === "CREATOR_ONLY") return false;
  if (memberRole === "ADMIN") return true;
  if (mode === "SELECTED_ROLES") {
    const [viewerRoleIds, memberRoleIds] = await Promise.all([
      loadViewerRoleIdsMap(connection, [assignmentId]).then(
        (m) => m.get(Number(assignmentId)) || [],
      ),
      loadMemberRoleIds(connection, chatId, userId),
    ]);
    return evaluateSubmissionVisibility({
      visibility: mode,
      createdBy,
      userId,
      memberRole,
      viewerRoleIds,
      memberRoleIds,
    });
  }
  const perms = await getMemberPermissions(
    connection,
    chatId,
    userId,
    memberRole,
  );
  return evaluateSubmissionVisibility({
    visibility: mode,
    createdBy,
    userId,
    memberRole,
    canViewSubmissionsPerm: perms?.canViewSubmissions,
  });
}

// parses and validates assignment configuration fields with optional existing row defaults
function parseAssignmentConfig(body = {}, existing = null) {
  const parseBool = (key, defaultVal) => {
    const raw = body[key];
    if (raw === undefined) return defaultVal;
    if (typeof raw !== "boolean") {
      throw new GroupRoleError(400, `${key} must be a boolean.`);
    }
    return raw;
  };

  const allowLate = parseBool(
    "allowLate",
    existing ? existing.ALLOW_LATE === "Y" : true,
  );
  const requireId = parseBool(
    "requireId",
    existing ? existing.REQUIRE_SUBMITTER_ID === "Y" : false,
  );
  const requireSection = parseBool(
    "requireSection",
    existing ? existing.REQUIRE_SECTION === "Y" : false,
  );
  const requireDepartment = parseBool(
    "requireDepartment",
    existing ? existing.REQUIRE_DEPARTMENT === "Y" : false,
  );

  let submissionVisibility = existing
    ? existing.SUBMISSION_VISIBILITY || "ROLE_DEFAULT"
    : "ROLE_DEFAULT";
  if (body.submissionVisibility !== undefined) {
    if (
      typeof body.submissionVisibility !== "string" ||
      !VALID_SUBMISSION_VISIBILITIES.has(body.submissionVisibility)
    ) {
      throw new GroupRoleError(
        400,
        "submissionVisibility must be CREATOR_ONLY, SELECTED_ROLES, or ROLE_DEFAULT.",
      );
    }
    submissionVisibility = body.submissionVisibility;
  }

  let viewerRoleIdsProvided = false;
  let viewerRoleIds = [];
  if (body.viewerRoleIds !== undefined) {
    viewerRoleIdsProvided = true;
    if (!Array.isArray(body.viewerRoleIds)) {
      throw new GroupRoleError(400, "viewerRoleIds must be an array.");
    }
    const seen = new Set();
    for (const rawId of body.viewerRoleIds) {
      const id = Number(rawId);
      if (!Number.isSafeInteger(id) || id < 1) {
        throw new GroupRoleError(
          400,
          "viewerRoleIds must contain valid positive role IDs.",
        );
      }
      if (!seen.has(id)) {
        seen.add(id);
        viewerRoleIds.push(id);
      }
    }
  }

  return {
    allowLate,
    requireId,
    requireSection,
    requireDepartment,
    submissionVisibility,
    viewerRoleIds,
    viewerRoleIdsProvided,
  };
}

// validates that all viewer role ids exist in the target group
async function validateViewerRoleIds(connection, chatId, roleIds) {
  if (!roleIds.length) return;
  const binds = { chatId };
  const placeholders = roleIds.map((id, i) => {
    const key = `r${i}`;
    binds[key] = Number(id);
    return `:${key}`;
  });
  const { rows } = await connection.execute(
    `SELECT ROLE_ID FROM GROUP_ROLE
     WHERE CHAT_ID = :chatId AND ROLE_ID IN (${placeholders.join(", ")})`,
    binds,
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  if (rows.length !== roleIds.length) {
    throw new GroupRoleError(
      400,
      "One or more viewer roles do not belong to this group.",
    );
  }
}

// replaces assignment submission viewer role mappings inside the active transaction
async function replaceViewerRoles(connection, chatId, assignmentId, roleIds) {
  await connection.execute(
    `DELETE FROM ASSIGNMENT_SUBMISSION_VIEWER WHERE ASSIGNMENT_ID = :assignmentId`,
    { assignmentId },
    { autoCommit: false },
  );
  if (roleIds.length > 0) {
    await connection.executeMany(
      `INSERT INTO ASSIGNMENT_SUBMISSION_VIEWER (ASSIGNMENT_ID, ROLE_ID, CHAT_ID)
       VALUES (:assignmentId, :roleId, :chatId)`,
      roleIds.map((roleId) => ({ assignmentId, roleId, chatId })),
      { autoCommit: false },
    );
  }
}

// replaces assignment attachment rows inside the active transaction
async function insertAssignmentAttachments(
  connection,
  assignmentId,
  attachments,
) {
  if (!Array.isArray(attachments) || attachments.length === 0) return;
  const insertAttSql = `
    INSERT INTO ASSIGNMENT_ATTACHMENT (ASSIGNMENT_ID, FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE)
    VALUES (:assignmentId, :fileName, :filePath, :fileType, :fileSize)
  `;
  for (const att of attachments) {
    const filePath = att.filePath || att.fileUrl || att.url || att.path || "";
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

// decrypts a stored url when encrypted with enc:v1:
function unwrapStoredUrl(raw) {
  if (!raw) return "";
  const decrypted = decryptText(String(raw));
  if (!decrypted || decrypted === DECRYPT_FAILURE_SENTINEL) return "";
  return decrypted.trim();
}

// derives a saved audience role id per assignment from stored audience user ids
async function loadAudienceRoleIdsMap(connection, chatId, assignmentsMap) {
  const assignmentIds = Array.from(assignmentsMap.keys());
  if (assignmentIds.length === 0) return new Map();

  const placeholders = assignmentIds.map((_, index) => `:aid${index}`);
  const binds = {};
  assignmentIds.forEach((aid, index) => {
    binds[`aid${index}`] = Number(aid);
  });

  const [audienceRes, roleMembersRes, adminRes] = await Promise.all([
    connection.execute(
      `SELECT POST_ID, USER_ID FROM GROUP_POST_AUDIENCE
       WHERE POST_TYPE = 'ASSIGNMENT' AND POST_ID IN (${placeholders.join(", ")})`,
      binds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    ),
    connection.execute(
      `SELECT cmr.ROLE_ID, cmr.USER_ID
       FROM CHAT_MEMBER_ROLE cmr
       JOIN CHAT_MEMBER cm ON cm.CHAT_ID = cmr.CHAT_ID
         AND cm.USER_ID = cmr.USER_ID AND cm.LEFT_AT IS NULL
       WHERE cmr.CHAT_ID = :chatId`,
      { chatId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    ),
    connection.execute(
      `SELECT USER_ID FROM CHAT_MEMBER
       WHERE CHAT_ID = :chatId AND ROLE = 'ADMIN' AND LEFT_AT IS NULL`,
      { chatId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    ),
  ]);

  const audienceByAssignment = new Map();
  for (const row of audienceRes.rows) {
    const key = Number(row.POST_ID);
    if (!audienceByAssignment.has(key)) audienceByAssignment.set(key, new Set());
    audienceByAssignment.get(key).add(Number(row.USER_ID));
  }

  const roleMembers = new Map();
  for (const row of roleMembersRes.rows) {
    const key = Number(row.ROLE_ID);
    if (!roleMembers.has(key)) roleMembers.set(key, new Set());
    roleMembers.get(key).add(Number(row.USER_ID));
  }

  const adminIds = new Set(adminRes.rows.map((row) => Number(row.USER_ID)));

  // audience rows store recipients, not the role, so only match when one role explains them exactly
  const roleIdByAssignment = new Map();
  for (const [aid, item] of assignmentsMap.entries()) {
    const key = Number(aid);
    const audienceIds = audienceByAssignment.get(key);
    if (!audienceIds || audienceIds.size === 0) {
      roleIdByAssignment.set(key, null);
      continue;
    }

    const allowedExtras = new Set(adminIds);
    if (item.createdBy != null) allowedExtras.add(Number(item.createdBy));

    const candidates = [];
    for (const [roleId, members] of roleMembers.entries()) {
      if (members.size === 0) continue;
      let containsAll = true;
      for (const memberId of members) {
        if (!audienceIds.has(memberId)) {
          containsAll = false;
          break;
        }
      }
      if (!containsAll) continue;
      const extras = Array.from(audienceIds).filter(
        (uid) => !members.has(uid),
      );
      if (
        extras.length === 0 ||
        (extras.length === 1 && allowedExtras.has(extras[0]))
      ) {
        candidates.push(roleId);
      }
    }
    roleIdByAssignment.set(
      key,
      candidates.length === 1 ? candidates[0] : null,
    );
  }

  return roleIdByAssignment;
}

export async function handleGetAssignments(req, res, chatId) {
  const userId = req.user?.userId || req.userId;
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const rawLimit = parsedUrl.searchParams.get("limit");
  const rawOffset = parsedUrl.searchParams.get("offset");
  const rawItemId = parsedUrl.searchParams.get("itemId");

  const hasPagination = rawLimit !== null || rawOffset !== null;
  const parsedLimit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : 5;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 50)
    : 5;
  const parsedOffset = rawOffset !== null ? Number.parseInt(rawOffset, 10) : 0;
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;
  const itemId =
    rawItemId && /^\d+$/.test(rawItemId.trim())
      ? Number(rawItemId.trim())
      : null;

  let connection;
  try {
    connection = await getConnection();
    const baseWhere = `
      WHERE a.CHAT_ID = :chatId
        AND ${audienceFilter("ASSIGNMENT", "a.ASSIGNMENT_ID")}
        AND EXISTS (SELECT 1 FROM CHAT_MEMBER cm WHERE cm.CHAT_ID = a.CHAT_ID
          AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL)
        ${itemId !== null ? "AND a.ASSIGNMENT_ID = :itemId" : ""}
    `;
    const baseBinds =
      itemId !== null ? { chatId, userId, itemId } : { chatId, userId };

    let total = null;
    if (hasPagination && itemId === null) {
      const countRes = await connection.execute(
        `SELECT COUNT(*) AS TOTAL FROM ASSIGNMENT a ${baseWhere}`,
        baseBinds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );
      total = Number(countRes.rows[0]?.TOTAL || 0);
    }

    const sql =
      hasPagination && itemId === null
        ? `
          SELECT pa.ASSIGNMENT_ID, pa.CREATED_BY, pa.TITLE, pa.DESCRIPTION, pa.DUE_DATE, pa.IS_LOCKED,
                 pa.CREATED_AT, pa.ALLOW_LATE, pa.REQUIRE_SUBMITTER_ID, pa.REQUIRE_SECTION,
                 pa.REQUIRE_DEPARTMENT, pa.SUBMISSION_VISIBILITY,
                 s.SUBMISSION_ID, s.FILE_URL, s.FILE_NAME, s.SUBMITTED_AT, s.NOTE,
                 s.SUBMITTED_IDENTIFIER, s.SUBMITTED_SECTION, s.SUBMITTED_DEPARTMENT,
                 s.STATUS, s.REJECTION_NOTE, s.MESSAGE_ID,
                 aa.ATTACHMENT_ID, aa.FILE_NAME AS ATT_FILE_NAME, aa.FILE_PATH AS ATT_FILE_PATH,
                 aa.FILE_TYPE AS ATT_FILE_TYPE, aa.FILE_SIZE AS ATT_FILE_SIZE
          FROM (
            SELECT a.ASSIGNMENT_ID, a.CREATED_BY, a.TITLE, a.DESCRIPTION, a.DUE_DATE, a.IS_LOCKED,
                   a.CREATED_AT, a.ALLOW_LATE, a.REQUIRE_SUBMITTER_ID, a.REQUIRE_SECTION,
                   a.REQUIRE_DEPARTMENT, a.SUBMISSION_VISIBILITY
            FROM ASSIGNMENT a
            ${baseWhere}
            ORDER BY a.CREATED_AT DESC, a.ASSIGNMENT_ID DESC
            OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY
          ) pa
          LEFT JOIN ASSIGNMENT_SUBMISSION s ON pa.ASSIGNMENT_ID = s.ASSIGNMENT_ID AND s.USER_ID = :userId
          LEFT JOIN ASSIGNMENT_ATTACHMENT aa ON pa.ASSIGNMENT_ID = aa.ASSIGNMENT_ID
          ORDER BY pa.CREATED_AT DESC, pa.ASSIGNMENT_ID DESC, aa.ATTACHMENT_ID ASC
        `
        : `
          SELECT a.ASSIGNMENT_ID, a.CREATED_BY, a.TITLE, a.DESCRIPTION, a.DUE_DATE, a.IS_LOCKED,
                 a.CREATED_AT, a.ALLOW_LATE, a.REQUIRE_SUBMITTER_ID, a.REQUIRE_SECTION,
                 a.REQUIRE_DEPARTMENT, a.SUBMISSION_VISIBILITY,
                 s.SUBMISSION_ID, s.FILE_URL, s.FILE_NAME, s.SUBMITTED_AT, s.NOTE,
                 s.SUBMITTED_IDENTIFIER, s.SUBMITTED_SECTION, s.SUBMITTED_DEPARTMENT,
                 s.STATUS, s.REJECTION_NOTE, s.MESSAGE_ID,
                 aa.ATTACHMENT_ID, aa.FILE_NAME AS ATT_FILE_NAME, aa.FILE_PATH AS ATT_FILE_PATH,
                 aa.FILE_TYPE AS ATT_FILE_TYPE, aa.FILE_SIZE AS ATT_FILE_SIZE
          FROM ASSIGNMENT a
          LEFT JOIN ASSIGNMENT_SUBMISSION s ON a.ASSIGNMENT_ID = s.ASSIGNMENT_ID AND s.USER_ID = :userId
          LEFT JOIN ASSIGNMENT_ATTACHMENT aa ON a.ASSIGNMENT_ID = aa.ASSIGNMENT_ID
          ${baseWhere}
          ORDER BY a.CREATED_AT DESC, a.ASSIGNMENT_ID DESC, aa.ATTACHMENT_ID ASC
        `;

    const queryBinds =
      hasPagination && itemId === null
        ? { ...baseBinds, offset, limit }
        : baseBinds;

    const result = await connection.execute(sql, queryBinds, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    });

    const assignmentsMap = new Map();
    for (const row of result.rows) {
      if (!assignmentsMap.has(row.ASSIGNMENT_ID)) {
        assignmentsMap.set(row.ASSIGNMENT_ID, {
          assignmentId: row.ASSIGNMENT_ID,
          createdBy: row.CREATED_BY,
          title: row.TITLE,
          description: row.DESCRIPTION,
          dueDate: row.DUE_DATE,
          isLocked: row.IS_LOCKED === "Y",
          createdAt: row.CREATED_AT,
          allowLate: row.ALLOW_LATE !== "N",
          requireId: row.REQUIRE_SUBMITTER_ID === "Y",
          requireSection: row.REQUIRE_SECTION === "Y",
          requireDepartment: row.REQUIRE_DEPARTMENT === "Y",
          submissionVisibility: row.SUBMISSION_VISIBILITY || "ROLE_DEFAULT",
          viewerRoleIds: [],
          submissionCount: 0,
          canViewSubmissions: false,
          attachments: [],
          userSubmission: row.SUBMISSION_ID
            ? {
                submissionId: row.SUBMISSION_ID,
                fileUrl: row.FILE_URL,
                filePath: row.FILE_URL,
                fileName: row.FILE_NAME,
                submittedAt: row.SUBMITTED_AT,
                note: row.NOTE,
                submittedIdentifier: row.SUBMITTED_IDENTIFIER || null,
                submittedSection: row.SUBMITTED_SECTION || null,
                submittedDepartment: row.SUBMITTED_DEPARTMENT || null,
                status: row.STATUS || "SUBMITTED",
                rejectionNote: row.REJECTION_NOTE || null,
                messageId: row.MESSAGE_ID || null,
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

    const assignmentIds = Array.from(assignmentsMap.keys());
    if (assignmentIds.length > 0) {
      const [memberRole, viewerRoleIdsMap, submissionCountMap, audienceRoleIdsMap] =
        await Promise.all([
          getUserRole(connection, chatId, userId),
          loadViewerRoleIdsMap(connection, assignmentIds),
          loadSubmissionCountMap(connection, assignmentIds),
          loadAudienceRoleIdsMap(connection, chatId, assignmentsMap),
        ]);
      const [perms, memberRoleIds] = await Promise.all([
        memberRole
          ? getMemberPermissions(connection, chatId, userId, memberRole)
          : Promise.resolve(null),
        memberRole === "ADMIN"
          ? Promise.resolve([])
          : loadMemberRoleIds(connection, chatId, userId),
      ]);

      for (const [aid, item] of assignmentsMap.entries()) {
        const viewerRoleIds = viewerRoleIdsMap.get(Number(aid)) || [];
        item.viewerRoleIds = viewerRoleIds;
        item.roleId = audienceRoleIdsMap.get(Number(aid)) ?? null;
        item.submissionCount = submissionCountMap.get(Number(aid)) || 0;
        item.canViewSubmissions = evaluateSubmissionVisibility({
          visibility: item.submissionVisibility,
          createdBy: item.createdBy,
          userId,
          memberRole,
          canViewSubmissionsPerm: perms?.canViewSubmissions,
          viewerRoleIds,
          memberRoleIds,
        });
      }
    }

    const assignments = Array.from(assignmentsMap.values());
    const effectiveTotal = total !== null ? total : assignments.length;
    const hasMore =
      hasPagination && itemId === null
        ? offset + assignments.length < effectiveTotal
        : false;
    const groupType = await getGroupType(connection, chatId);
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        assignments,
        groupType,
        total: effectiveTotal,
        hasMore,
        limit: hasPagination && itemId === null ? limit : assignments.length,
        offset: hasPagination && itemId === null ? offset : 0,
      }),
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
  const body = req.body || {};
  const { title, description, dueDate, attachments, roleId, audienceRoleId } =
    body;

  if (!title || !String(title).trim()) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Title is required" }));
  }

  let config;
  try {
    config = parseAssignmentConfig(body);
  } catch (err) {
    if (respondRoleError(res, err)) return;
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: err.message }));
  }

  const resolvedRoleId =
    audienceRoleId !== undefined ? audienceRoleId : roleId;
  const normalizedAudienceRoleId =
    resolvedRoleId == null
      ? null
      : typeof resolvedRoleId === "string" && /^\d+$/.test(resolvedRoleId.trim())
        ? Number(resolvedRoleId.trim())
        : resolvedRoleId;

  let connection;
  try {
    connection = await getConnection();
    const groupType = await getGroupType(connection, chatId);
    const term = getWorkTerm(groupType);
    const role = await getUserRole(connection, chatId, userId);
    const perms = role
      ? await getMemberPermissions(connection, chatId, userId, role)
      : null;
    if (role !== "ADMIN" && !perms?.canManageTasks) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: `Only admins can create ${term.lowerPlural}`,
        }),
      );
    }

    if (config.viewerRoleIds.length > 0) {
      await validateViewerRoleIds(connection, chatId, config.viewerRoleIds);
    }

    const recipients = await resolveAudience(
      connection,
      chatId,
      userId,
      normalizedAudienceRoleId,
    );
    const parsedDueDate = dueDate
      ? new Date(dueDate)
      : legacyDueDate
        ? null
        : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    if (
      !legacyDueDate &&
      parsedDueDate &&
      Number.isNaN(parsedDueDate.getTime())
    ) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Invalid dueDate" }));
    }
    const dueDateValue = legacyDueDate
      ? "TO_TIMESTAMP(:dueDate, 'YYYY-MM-DD HH24:MI:SS')"
      : ":dueDate";

    const sql = `
      INSERT INTO ASSIGNMENT (
        CHAT_ID, CREATED_BY, TITLE, DESCRIPTION, DUE_DATE,
        ALLOW_LATE, REQUIRE_SUBMITTER_ID, REQUIRE_SECTION,
        REQUIRE_DEPARTMENT, SUBMISSION_VISIBILITY
      )
      VALUES (
        :chatId, :userId, :title, :description, ${dueDateValue},
        :allowLate, :requireId, :requireSection,
        :requireDepartment, :submissionVisibility
      )
      RETURNING ASSIGNMENT_ID INTO :assignmentId
    `;

    const result = await connection.execute(
      sql,
      {
        chatId,
        userId,
        title: String(title).trim(),
        description: description || "",
        dueDate: legacyDueDate ? dueDate || null : parsedDueDate,
        allowLate: config.allowLate ? "Y" : "N",
        requireId: config.requireId ? "Y" : "N",
        requireSection: config.requireSection ? "Y" : "N",
        requireDepartment: config.requireDepartment ? "Y" : "N",
        submissionVisibility: config.submissionVisibility,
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

    if (
      config.submissionVisibility === "SELECTED_ROLES" &&
      config.viewerRoleIds.length > 0
    ) {
      await replaceViewerRoles(
        connection,
        chatId,
        assignmentId,
        config.viewerRoleIds,
      );
    }

    await insertAssignmentAttachments(connection, assignmentId, attachments);

    // Also post a big assignment message (with any attached question files) into the group chat
    const formattedDue =
      parsedDueDate && !Number.isNaN(parsedDueDate.getTime())
        ? parsedDueDate.toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
          })
        : "";

    const formattedText = `📝 ${term.singular.toUpperCase()}: ${String(title).trim()}${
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
        ? `${String(title).trim()} (Due: ${formattedDue})`
        : String(title).trim(),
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
        title: String(title).trim(),
      });
    } catch (socketErr) {
      console.warn("Assignment socket broadcast warning:", socketErr.message);
    }

    dispatchGroupNotifications(notifications);

    res.writeHead(201, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        message: `${term.singular} created successfully`,
        assignmentId,
        chatMessage: messagePayload,
        allowLate: config.allowLate,
        requireId: config.requireId,
        requireSection: config.requireSection,
        requireDepartment: config.requireDepartment,
        submissionVisibility: config.submissionVisibility,
        viewerRoleIds:
          config.submissionVisibility === "SELECTED_ROLES"
            ? config.viewerRoleIds
            : [],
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

// updates assignment metadata, config flags, visibility, audience, and attachments
export async function handleUpdateAssignment(req, res, assignmentId) {
  const userId = req.user?.userId || req.userId;
  const body = req.body || {};
  const id = Number(assignmentId);
  if (!Number.isSafeInteger(id) || id < 1) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Invalid assignmentId" }));
  }

  let connection;
  try {
    connection = await getConnection();
    const existingRes = await connection.execute(
      `SELECT a.ASSIGNMENT_ID, a.CHAT_ID, a.CREATED_BY, a.TITLE, a.DESCRIPTION,
              a.DUE_DATE, a.IS_LOCKED, a.ALLOW_LATE, a.REQUIRE_SUBMITTER_ID,
              a.REQUIRE_SECTION, a.REQUIRE_DEPARTMENT, a.SUBMISSION_VISIBILITY,
              cm.ROLE AS MEMBER_ROLE
       FROM ASSIGNMENT a
       LEFT JOIN CHAT_MEMBER cm ON cm.CHAT_ID = a.CHAT_ID
         AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
       WHERE a.ASSIGNMENT_ID = :assignmentId`,
      { assignmentId: id, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Assignment not found" }));
    }

    const isCreator = Number(existing.CREATED_BY) === Number(userId);
    const isAdmin = existing.MEMBER_ROLE === "ADMIN";
    if (!existing.MEMBER_ROLE || (!isCreator && !isAdmin)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "Only the creator or a group admin can edit this assignment",
        }),
      );
    }

    const config = parseAssignmentConfig(body, existing);

    const nextTitle =
      body.title !== undefined ? String(body.title).trim() : existing.TITLE;
    if (!nextTitle) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Title cannot be empty" }));
    }

    const nextDescription =
      body.description !== undefined
        ? String(body.description ?? "")
        : existing.DESCRIPTION;

    let nextDueDate = existing.DUE_DATE;
    if (body.dueDate !== undefined) {
      if (body.dueDate === null || body.dueDate === "") {
        nextDueDate = null;
      } else {
        const parsed = new Date(body.dueDate);
        if (Number.isNaN(parsed.getTime())) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Invalid dueDate" }));
        }
        nextDueDate = parsed;
      }
    }

    if (config.viewerRoleIdsProvided && config.viewerRoleIds.length > 0) {
      await validateViewerRoleIds(
        connection,
        existing.CHAT_ID,
        config.viewerRoleIds,
      );
    }

    let audienceChanged = false;
    let recipients = null;
    if (body.audienceRoleId !== undefined || body.roleId !== undefined) {
      const rawRoleId =
        body.audienceRoleId !== undefined ? body.audienceRoleId : body.roleId;
      const normalizedAudienceRoleId =
        rawRoleId == null
          ? null
          : typeof rawRoleId === "string" && /^\d+$/.test(rawRoleId.trim())
            ? Number(rawRoleId.trim())
            : rawRoleId;
      recipients = await resolveAudience(
        connection,
        existing.CHAT_ID,
        userId,
        normalizedAudienceRoleId,
      );
      audienceChanged = true;
    }

    if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "attachments must be an array" }));
    }

    await connection.execute(
      `UPDATE ASSIGNMENT
       SET TITLE = :title,
           DESCRIPTION = :description,
           DUE_DATE = :dueDate,
           ALLOW_LATE = :allowLate,
           REQUIRE_SUBMITTER_ID = :requireId,
           REQUIRE_SECTION = :requireSection,
           REQUIRE_DEPARTMENT = :requireDepartment,
           SUBMISSION_VISIBILITY = :submissionVisibility,
           UPDATED_AT = CURRENT_TIMESTAMP
       WHERE ASSIGNMENT_ID = :assignmentId`,
      {
        title: nextTitle,
        description: nextDescription,
        dueDate: nextDueDate,
        allowLate: config.allowLate ? "Y" : "N",
        requireId: config.requireId ? "Y" : "N",
        requireSection: config.requireSection ? "Y" : "N",
        requireDepartment: config.requireDepartment ? "Y" : "N",
        submissionVisibility: config.submissionVisibility,
        assignmentId: id,
      },
      { autoCommit: false },
    );

    if (config.submissionVisibility === "SELECTED_ROLES") {
      if (config.viewerRoleIdsProvided) {
        await replaceViewerRoles(
          connection,
          existing.CHAT_ID,
          id,
          config.viewerRoleIds,
        );
      }
    } else {
      await replaceViewerRoles(connection, existing.CHAT_ID, id, []);
    }

    if (audienceChanged) {
      await connection.execute(
        `DELETE FROM GROUP_POST_AUDIENCE
         WHERE POST_TYPE = 'ASSIGNMENT' AND POST_ID = :assignmentId`,
        { assignmentId: id },
        { autoCommit: false },
      );
      await saveAudience(
        connection,
        existing.CHAT_ID,
        "ASSIGNMENT",
        id,
        recipients,
      );
    }

    if (body.attachments !== undefined) {
      await connection.execute(
        `DELETE FROM ASSIGNMENT_ATTACHMENT WHERE ASSIGNMENT_ID = :assignmentId`,
        { assignmentId: id },
        { autoCommit: false },
      );
      await insertAssignmentAttachments(connection, id, body.attachments);
    }

    const viewerRoleIdsMap = await loadViewerRoleIdsMap(connection, [id]);
    const finalViewerRoleIds = viewerRoleIdsMap.get(id) || [];
    const groupType = await getGroupType(connection, existing.CHAT_ID);
    const term = getWorkTerm(groupType);

    await connection.commit();

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        message: `${term.singular} updated successfully`,
        assignment: {
          assignmentId: id,
          createdBy: existing.CREATED_BY,
          title: nextTitle,
          description: nextDescription,
          dueDate: nextDueDate,
          isLocked: existing.IS_LOCKED === "Y",
          allowLate: config.allowLate,
          requireId: config.requireId,
          requireSection: config.requireSection,
          requireDepartment: config.requireDepartment,
          submissionVisibility: config.submissionVisibility,
          viewerRoleIds: finalViewerRoleIds,
        },
      }),
    );
  } catch (err) {
    if (respondRoleError(res, err)) return;
    console.error("Update Assignment Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch (e) {}
    }
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to update assignment" }));
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {}
    }
  }
}

// deletes an assignment, cascades db rows, and cleans up unreferenced cloudinary assets
export async function handleDeleteAssignment(req, res, assignmentId) {
  const userId = req.user?.userId || req.userId;
  const id = Number(assignmentId);
  if (!Number.isSafeInteger(id) || id < 1) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Invalid assignmentId" }));
  }

  let connection;
  try {
    connection = await getConnection();

    const existingRes = await connection.execute(
      `SELECT a.ASSIGNMENT_ID, a.CHAT_ID, a.CREATED_BY, cm.ROLE AS MEMBER_ROLE
       FROM ASSIGNMENT a
       LEFT JOIN CHAT_MEMBER cm ON cm.CHAT_ID = a.CHAT_ID
         AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
       WHERE a.ASSIGNMENT_ID = :assignmentId`,
      { assignmentId: id, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Assignment not found" }));
    }

    const isCreator = Number(existing.CREATED_BY) === Number(userId);
    const isAdmin = existing.MEMBER_ROLE === "ADMIN";
    if (!existing.MEMBER_ROLE || (!isCreator && !isAdmin)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "Only the creator or a group admin can delete this assignment",
        }),
      );
    }

    const [attRes, subRes] = await Promise.all([
      connection.execute(
        `SELECT FILE_PATH FROM ASSIGNMENT_ATTACHMENT WHERE ASSIGNMENT_ID = :assignmentId`,
        { assignmentId: id },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      ),
      connection.execute(
        `SELECT FILE_URL FROM ASSIGNMENT_SUBMISSION WHERE ASSIGNMENT_ID = :assignmentId`,
        { assignmentId: id },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      ),
    ]);

    const attachmentUrls = attRes.rows
      .map((r) => unwrapStoredUrl(r.FILE_PATH))
      .filter(Boolean);
    const submissionUrls = subRes.rows
      .map((r) => unwrapStoredUrl(r.FILE_URL))
      .filter(Boolean);
    const deletedSubmissionsCount = subRes.rows.length;

    // delete first so the assignment's own attachment/submission rows are already gone before scanning references
    await connection.execute(
      `DELETE FROM GROUP_POST_AUDIENCE WHERE POST_TYPE = 'ASSIGNMENT' AND POST_ID = :assignmentId`,
      { assignmentId: id },
      { autoCommit: false },
    );
    await connection.execute(
      `DELETE FROM ASSIGNMENT WHERE ASSIGNMENT_ID = :assignmentId`,
      { assignmentId: id },
      { autoCommit: false },
    );
    await connection.commit();

    const candidateUrls = [...attachmentUrls, ...submissionUrls];
    let urlsToDestroy = [];
    if (candidateUrls.length > 0) {
      // surviving group timeline/chat message attachments and notice attachments may still share these assets
      const [msgAttRes, noticeAttRes, assignAttRes, assignSubRes] =
        await Promise.all([
          connection.execute(
            `SELECT FILE_PATH FROM ATTACHMENT WHERE FILE_PATH IS NOT NULL`,
            {},
            { outFormat: oracledb.OUT_FORMAT_OBJECT },
          ),
          connection.execute(
            `SELECT FILE_PATH FROM NOTICE_ATTACHMENT WHERE FILE_PATH IS NOT NULL`,
            {},
            { outFormat: oracledb.OUT_FORMAT_OBJECT },
          ),
          connection.execute(
            `SELECT FILE_PATH FROM ASSIGNMENT_ATTACHMENT WHERE FILE_PATH IS NOT NULL`,
            {},
            { outFormat: oracledb.OUT_FORMAT_OBJECT },
          ),
          connection.execute(
            `SELECT FILE_URL AS FILE_PATH FROM ASSIGNMENT_SUBMISSION WHERE FILE_URL IS NOT NULL`,
            {},
            { outFormat: oracledb.OUT_FORMAT_OBJECT },
          ),
        ]);

      const referencedUrls = new Set();
      const referencedAssetKeys = new Set();
      let hasUndecryptableReference = false;
      for (const row of [
        ...msgAttRes.rows,
        ...noticeAttRes.rows,
        ...assignAttRes.rows,
        ...assignSubRes.rows,
      ]) {
        const rawPath = row.FILE_PATH;
        if (!rawPath) continue;
        const plainUrl = unwrapStoredUrl(rawPath);
        if (!plainUrl) {
          // an uninspectable referencing row must never lead to deleting a live asset
          hasUndecryptableReference = true;
          console.warn(
            "[Assignment Delete] Skipping Cloudinary cleanup: undecryptable attachment reference found",
          );
          continue;
        }
        referencedUrls.add(plainUrl);
        const parsed = parseCloudinaryAsset(plainUrl);
        if (parsed) {
          referencedAssetKeys.add(`${parsed.resourceType}:${parsed.publicId}`);
        }
      }

      if (!hasUndecryptableReference) {
        urlsToDestroy = candidateUrls.filter((url) => {
          if (referencedUrls.has(url)) return false;
          const parsed = parseCloudinaryAsset(url);
          return !(
            parsed &&
            referencedAssetKeys.has(`${parsed.resourceType}:${parsed.publicId}`)
          );
        });
      }
    }

    if (urlsToDestroy.length > 0) {
      await destroyCloudinaryAssets(urlsToDestroy);
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ deleted: true, deletedSubmissionsCount }));
  } catch (err) {
    console.error("Delete Assignment Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch (e) {}
    }
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to delete assignment" }));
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
  const submittedIdentifier =
    body.submittedIdentifier != null
      ? String(body.submittedIdentifier).trim()
      : "";
  const submittedSection =
    body.submittedSection != null ? String(body.submittedSection).trim() : "";
  const submittedDepartment =
    body.submittedDepartment != null
      ? String(body.submittedDepartment).trim()
      : "";

  if (!fileUrl) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ error: "fileUrl or filePath is required" }),
    );
  }
  if (
    submittedIdentifier.length > 100 ||
    submittedSection.length > 100 ||
    submittedDepartment.length > 100
  ) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        error: "Submission identifier, section, and department must be 100 characters or fewer",
      }),
    );
  }

  let connection;
  try {
    connection = await getConnection();

    const checkLockSql = `SELECT a.IS_LOCKED, a.CHAT_ID, a.TITLE, a.DUE_DATE, a.ALLOW_LATE,
             a.REQUIRE_SUBMITTER_ID, a.REQUIRE_SECTION, a.REQUIRE_DEPARTMENT
      FROM ASSIGNMENT a
      JOIN CHAT_MEMBER cm ON cm.CHAT_ID = a.CHAT_ID
        AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
      WHERE a.ASSIGNMENT_ID = :assignmentId AND ${audienceFilter("ASSIGNMENT", "a.ASSIGNMENT_ID")}`;
    const lockRes = await connection.execute(
      checkLockSql,
      { assignmentId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    if (lockRes.rows.length === 0) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Assignment not found" }));
    }

    const assignment = lockRes.rows[0];
    const groupType = await getGroupType(connection, assignment.CHAT_ID);
    const term = getWorkTerm(groupType);

    if (assignment.IS_LOCKED === "Y") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: `${term.singular} is locked` }));
    }

    if (
      assignment.ALLOW_LATE === "N" &&
      assignment.DUE_DATE &&
      Date.now() > new Date(assignment.DUE_DATE).getTime()
    ) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: `Late submissions are not allowed for this ${term.lowerSingular}`,
        }),
      );
    }

    if (assignment.REQUIRE_SUBMITTER_ID === "Y" && !submittedIdentifier) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "ID is required for this submission" }),
      );
    }
    if (
      groupType === "STUDY" &&
      assignment.REQUIRE_SECTION === "Y" &&
      !submittedSection
    ) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "Section is required for this submission" }),
      );
    }
    if (
      groupType === "WORK" &&
      assignment.REQUIRE_DEPARTMENT === "Y" &&
      !submittedDepartment
    ) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "Department is required for this submission" }),
      );
    }

    const recipients = await loadAudience(
      connection,
      "ASSIGNMENT",
      Number(assignmentId),
      assignment.CHAT_ID,
    );
    const chatMessage = await insertGroupAnnouncementMessage(connection, {
      chatId: assignment.CHAT_ID,
      senderId: userId,
      messageText: `Submitted ${term.lowerSingular}: ${assignment.TITLE}`,
      type: "TEXT",
      recipients,
    });
    // attach submission link for live chat clients
    chatMessage.SUBMISSION_REF = {
      assignmentId: Number(assignmentId),
      assignmentTitle: assignment.TITLE || "",
      groupType,
      searchQuery:
        submittedIdentifier ||
        chatMessage.SENDER_FULL_NAME ||
        chatMessage.SENDER_USERNAME ||
        "",
    };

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
          SUBMITTED_IDENTIFIER = :submittedIdentifier,
          SUBMITTED_SECTION = :submittedSection,
          SUBMITTED_DEPARTMENT = :submittedDepartment,
          MESSAGE_ID = :messageId,
          STATUS = 'SUBMITTED',
          REJECTION_NOTE = NULL,
          REJECTED_BY = NULL,
          REJECTED_AT = NULL,
          SUBMITTED_AT = CURRENT_TIMESTAMP
      WHEN NOT MATCHED THEN
        INSERT (
          ASSIGNMENT_ID, USER_ID, FILE_URL, FILE_NAME, FILE_TYPE, FILE_SIZE, NOTE,
          SUBMITTED_IDENTIFIER, SUBMITTED_SECTION, SUBMITTED_DEPARTMENT, MESSAGE_ID, STATUS
        )
        VALUES (
          :assignmentId, :userId, :fileUrl, :fileName, :fileType, :fileSize, :note,
          :submittedIdentifier, :submittedSection, :submittedDepartment, :messageId, 'SUBMITTED'
        )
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
        submittedIdentifier: submittedIdentifier || null,
        submittedSection: submittedSection || null,
        submittedDepartment: submittedDepartment || null,
        messageId: chatMessage.MESSAGE_ID,
      },
      { autoCommit: false },
    );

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
        message: `${term.singular} submitted successfully`,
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

// escapes oracle LIKE wildcards so literal % and _ match accurately
function escapeLikePattern(value) {
  return String(value).replace(/[\\%_]/g, "\\$&");
}

// finds an existing 1:1 direct chat or creates one inside the active transaction
async function findOrCreateDirectChat(connection, userId, recipientId) {
  const existing = await connection.execute(
    `SELECT cm1.CHAT_ID
     FROM CHAT_MEMBER cm1
     JOIN CHAT_MEMBER cm2 ON cm1.CHAT_ID = cm2.CHAT_ID
     JOIN CHAT c ON cm1.CHAT_ID = c.CHAT_ID
     WHERE cm1.USER_ID = :userId
       AND cm2.USER_ID = :recipientId
       AND c.CHAT_TYPE = 'DIRECT'`,
    { userId, recipientId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  if (existing.rows.length > 0) {
    return Number(existing.rows[0].CHAT_ID);
  }

  const created = await connection.execute(
    `INSERT INTO CHAT (CHAT_TYPE) VALUES ('DIRECT') RETURNING CHAT_ID INTO :chatId`,
    { chatId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
    { autoCommit: false },
  );
  const newChatId = Number(created.outBinds.chatId[0]);

  await connection.executeMany(
    `INSERT INTO CHAT_MEMBER (CHAT_ID, USER_ID, ROLE)
     VALUES (:chatId, :memberUserId, 'MEMBER')`,
    [
      { chatId: newChatId, memberUserId: Number(userId) },
      { chatId: newChatId, memberUserId: Number(recipientId) },
    ],
    { autoCommit: false },
  );
  return newChatId;
}

// inserts an encrypted rejection message (with optional reply target and attachment)
async function insertRejectionMessage(
  connection,
  { chatId, senderId, messageText, replyTo = null, attachment = null, recipients = null },
) {
  const senderRes = await connection.execute(
    `SELECT USERNAME, FULL_NAME, PROFILE_PICTURE FROM USERS WHERE USER_ID = :senderId`,
    { senderId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  const senderInfo = senderRes.rows[0] || {};
  const { text, encrypted } = fitGroupTimelineMessage(messageText, encryptText);

  const msgRes = await connection.execute(
    `INSERT INTO MESSAGE (CHAT_ID, SENDER_ID, MESSAGE_TEXT, MESSAGE_TYPE, REPLY_TO)
     VALUES (:chatId, :senderId, :messageText, 'TEXT', :replyTo)
     RETURNING MESSAGE_ID INTO :messageId`,
    {
      chatId,
      senderId,
      messageText: encrypted,
      replyTo: replyTo || null,
      messageId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
    },
    { autoCommit: false },
  );
  const newMessageId = Number(msgRes.outBinds.messageId[0]);

  const insertedAttachments = [];
  if (attachment?.fileUrl) {
    const fileName = attachment.fileName || "Submission";
    const safeFileType = normalizeDbFileType(attachment.fileType, fileName);
    const fileSize = Number(attachment.fileSize || 0);
    const attRes = await connection.execute(
      `INSERT INTO ATTACHMENT (MESSAGE_ID, FILE_NAME, FILE_PATH, FILE_TYPE, FILE_SIZE)
       VALUES (:messageId, :fileName, :filePath, :fileType, :fileSize)
       RETURNING ATTACHMENT_ID INTO :attId`,
      {
        messageId: newMessageId,
        fileName,
        filePath: encryptText(attachment.fileUrl),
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
      URL: attachment.fileUrl,
      FILE_TYPE: safeFileType,
      FILE_SIZE: fileSize,
    });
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
    SENDER_ID: Number(senderId),
    SENDER_USERNAME: senderInfo.USERNAME,
    SENDER_FULL_NAME: senderInfo.FULL_NAME,
    SENDER_PROFILE_PICTURE: senderInfo.PROFILE_PICTURE,
    MESSAGE_TEXT: text,
    MESSAGE_TYPE: "TEXT",
    REPLY_TO: replyTo || null,
    IS_EDITED: "N",
    SENT_AT: new Date().toISOString(),
    ATTACHMENTS: insertedAttachments,
  };
}

// gets assignment submissions
export async function handleGetAssignmentSubmissions(req, res, assignmentId) {
  const userId = req.user?.userId || req.userId;
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const rawSearch = (
    parsedUrl.searchParams.get("q") ??
    parsedUrl.searchParams.get("search") ??
    ""
  ).trim();
  const sortParam = (parsedUrl.searchParams.get("sort") || "latest")
    .trim()
    .toLowerCase();
  const orderDirection = sortParam === "oldest" ? "ASC" : "DESC";
  const rawLimit = parsedUrl.searchParams.get("limit");
  const rawOffset = parsedUrl.searchParams.get("offset");
  const hasPagination = rawLimit !== null || rawOffset !== null;
  const parsedLimit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : 10;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 50)
    : 10;
  const parsedOffset = rawOffset !== null ? Number.parseInt(rawOffset, 10) : 0;
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;

  let connection;
  try {
    connection = await getConnection();

    const authSql = `
      SELECT cm.ROLE, cm.CHAT_ID, a.CREATED_BY, a.SUBMISSION_VISIBILITY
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

    const authRow = authRes.rows[0];
    const allowed = authRow
      ? await canViewAssignmentSubmissions(connection, {
          chatId: authRow.CHAT_ID,
          assignmentId,
          userId,
          memberRole: authRow.ROLE,
          createdBy: authRow.CREATED_BY,
          submissionVisibility: authRow.SUBMISSION_VISIBILITY,
        })
      : false;

    if (!authRow || !allowed) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "You do not have permission to view submissions for this assignment",
        }),
      );
    }

    const binds = { assignmentId };
    let searchClause = "";
    if (rawSearch) {
      binds.searchPattern = `%${escapeLikePattern(rawSearch.toLowerCase())}%`;
      searchClause = `AND (
        LOWER(NVL(u.FULL_NAME, '')) LIKE :searchPattern ESCAPE '\\'
        OR LOWER(NVL(u.USERNAME, '')) LIKE :searchPattern ESCAPE '\\'
        OR LOWER(NVL(s.SUBMITTED_IDENTIFIER, '')) LIKE :searchPattern ESCAPE '\\'
      )`;
    }

    let total = null;
    if (hasPagination) {
      const countRes = await connection.execute(
        `SELECT COUNT(*) AS TOTAL
         FROM ASSIGNMENT_SUBMISSION s
         JOIN USERS u ON s.USER_ID = u.USER_ID
         WHERE s.ASSIGNMENT_ID = :assignmentId
           ${searchClause}`,
        binds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );
      total = Number(countRes.rows[0]?.TOTAL || 0);
    }

    const sql = `
      SELECT s.SUBMISSION_ID, s.ASSIGNMENT_ID, s.USER_ID AS STUDENT_ID, 
             u.FULL_NAME AS STUDENT_NAME, u.USERNAME AS STUDENT_USERNAME,
             s.FILE_URL, s.FILE_NAME, s.FILE_TYPE, s.FILE_SIZE, s.NOTE, s.SUBMITTED_AT,
             s.SUBMITTED_IDENTIFIER, s.SUBMITTED_SECTION, s.SUBMITTED_DEPARTMENT,
             s.MESSAGE_ID, s.STATUS, s.REJECTION_NOTE, s.REJECTED_BY, s.REJECTED_AT
      FROM ASSIGNMENT_SUBMISSION s
      JOIN USERS u ON s.USER_ID = u.USER_ID
      WHERE s.ASSIGNMENT_ID = :assignmentId
        ${searchClause}
      ORDER BY s.SUBMITTED_AT ${orderDirection}, s.SUBMISSION_ID ${orderDirection}
      ${hasPagination ? "OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY" : ""}
    `;

    const queryBinds = hasPagination ? { ...binds, offset, limit } : binds;
    const result = await connection.execute(
      sql,
      queryBinds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const submissions = result.rows.map((row) => ({
      submissionId: row.SUBMISSION_ID,
      assignmentId: row.ASSIGNMENT_ID,
      studentId: row.STUDENT_ID,
      studentName: row.STUDENT_NAME || row.STUDENT_USERNAME,
      studentUsername: row.STUDENT_USERNAME || null,
      fileUrl: row.FILE_URL,
      filePath: row.FILE_URL,
      fileName: row.FILE_NAME,
      fileType: row.FILE_TYPE,
      fileSize: row.FILE_SIZE,
      note: row.NOTE,
      submittedAt: row.SUBMITTED_AT,
      submittedIdentifier: row.SUBMITTED_IDENTIFIER || null,
      submittedSection: row.SUBMITTED_SECTION || null,
      submittedDepartment: row.SUBMITTED_DEPARTMENT || null,
      messageId: row.MESSAGE_ID || null,
      status: row.STATUS || "SUBMITTED",
      rejectionNote: row.REJECTION_NOTE || null,
      rejectedBy: row.REJECTED_BY || null,
      rejectedAt: row.REJECTED_AT || null,
    }));

    const effectiveTotal = total !== null ? total : submissions.length;
    const hasMore = hasPagination
      ? offset + submissions.length < effectiveTotal
      : false;

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        submissions,
        total: effectiveTotal,
        hasMore,
        limit: hasPagination ? limit : submissions.length,
        offset: hasPagination ? offset : 0,
      }),
    );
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

// rejects a submission and sends feedback either privately in a DM or as a group reply
export async function handleRejectSubmission(
  req,
  res,
  assignmentId,
  submissionId,
) {
  const userId = req.user?.userId || req.userId;
  const body = req.body || {};
  const aid = Number(assignmentId);
  const sid = Number(submissionId);
  const mode = typeof body.mode === "string" ? body.mode.trim().toUpperCase() : "";
  const rejectionNote =
    typeof body.rejectionNote === "string" ? body.rejectionNote.trim() : "";

  if (!Number.isSafeInteger(aid) || aid < 1 || !Number.isSafeInteger(sid) || sid < 1) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Invalid assignmentId or submissionId" }));
  }
  if (mode !== "PRIVATE" && mode !== "GROUP") {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "mode must be PRIVATE or GROUP" }));
  }
  if (!rejectionNote) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "rejectionNote is required" }));
  }
  if (rejectionNote.length > 1000) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ error: "rejectionNote must be 1000 characters or fewer" }),
    );
  }

  let connection;
  try {
    connection = await getConnection();

    const authRes = await connection.execute(
      `SELECT cm.ROLE, cm.CHAT_ID, a.CREATED_BY, a.SUBMISSION_VISIBILITY, a.TITLE
       FROM ASSIGNMENT a
       JOIN CHAT_MEMBER cm ON a.CHAT_ID = cm.CHAT_ID
       WHERE a.ASSIGNMENT_ID = :assignmentId AND cm.USER_ID = :userId
         AND cm.LEFT_AT IS NULL AND ${audienceFilter("ASSIGNMENT", "a.ASSIGNMENT_ID")}`,
      { assignmentId: aid, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const authRow = authRes.rows[0];
    const allowed = authRow
      ? await canViewAssignmentSubmissions(connection, {
          chatId: authRow.CHAT_ID,
          assignmentId: aid,
          userId,
          memberRole: authRow.ROLE,
          createdBy: authRow.CREATED_BY,
          submissionVisibility: authRow.SUBMISSION_VISIBILITY,
        })
      : false;

    if (!authRow || !allowed) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "You do not have permission to reject submissions for this assignment",
        }),
      );
    }

    const subRes = await connection.execute(
      `SELECT s.SUBMISSION_ID, s.ASSIGNMENT_ID, s.USER_ID, s.FILE_URL, s.FILE_NAME,
              s.FILE_TYPE, s.FILE_SIZE, s.MESSAGE_ID, u.FULL_NAME, u.USERNAME
       FROM ASSIGNMENT_SUBMISSION s
       JOIN USERS u ON u.USER_ID = s.USER_ID
       WHERE s.SUBMISSION_ID = :submissionId AND s.ASSIGNMENT_ID = :assignmentId`,
      { submissionId: sid, assignmentId: aid },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const submission = subRes.rows[0];
    if (!submission) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Submission not found" }));
    }

    const studentId = Number(submission.USER_ID);
    const studentName = submission.FULL_NAME || submission.USERNAME || "Member";

    if (mode === "PRIVATE") {
      if (studentId === Number(userId)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({ error: "Cannot send a private rejection to yourself" }),
        );
      }

      // block check must happen before mutating submission status
      const blockRes = await connection.execute(
        `SELECT 1 FROM BLOCKED_USER
         WHERE (USER_ID = :reviewerId AND BLOCKED_USER_ID = :studentId)
            OR (USER_ID = :studentId AND BLOCKED_USER_ID = :reviewerId)`,
        { reviewerId: userId, studentId },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );
      if (blockRes.rows.length > 0) {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            error: "Cannot send privately because messaging is blocked between you and this member.",
            code: "USER_BLOCKED",
          }),
        );
      }
    }

    const groupType = await getGroupType(connection, authRow.CHAT_ID);
    const term = getWorkTerm(groupType);

    await connection.execute(
      `UPDATE ASSIGNMENT_SUBMISSION
       SET STATUS = 'REJECTED',
           REJECTION_NOTE = :rejectionNote,
           REJECTED_BY = :rejectedBy,
           REJECTED_AT = CURRENT_TIMESTAMP
       WHERE SUBMISSION_ID = :submissionId AND ASSIGNMENT_ID = :assignmentId`,
      {
        rejectionNote,
        rejectedBy: userId,
        submissionId: sid,
        assignmentId: aid,
      },
      { autoCommit: false },
    );

    let targetChatId;
    let chatMessage;
    let recipientsForEmit;

    if (mode === "PRIVATE") {
      targetChatId = await findOrCreateDirectChat(connection, userId, studentId);
      const plainFileUrl = unwrapStoredUrl(submission.FILE_URL);
      chatMessage = await insertRejectionMessage(connection, {
        chatId: targetChatId,
        senderId: userId,
        messageText: `${term.singular} rejected (${authRow.TITLE}): ${rejectionNote}`,
        attachment: plainFileUrl
          ? {
              fileUrl: plainFileUrl,
              fileName: submission.FILE_NAME || "Submission",
              fileType: submission.FILE_TYPE,
              fileSize: submission.FILE_SIZE,
            }
          : null,
      });
      // emit to both user rooms in case the direct chat was just created
      recipientsForEmit = [Number(userId), studentId];
    } else {
      targetChatId = Number(authRow.CHAT_ID);
      const replyTo = submission.MESSAGE_ID ? Number(submission.MESSAGE_ID) : null;
      const recipients = await loadAudience(
        connection,
        "ASSIGNMENT",
        aid,
        targetChatId,
      );
      const groupText = replyTo
        ? `${term.singular} rejected (${authRow.TITLE}): ${rejectionNote}`
        : `${term.singular} rejected for ${studentName} (${authRow.TITLE}): ${rejectionNote}`;
      chatMessage = await insertRejectionMessage(connection, {
        chatId: targetChatId,
        senderId: userId,
        messageText: groupText,
        replyTo,
        recipients,
      });
      recipientsForEmit = recipients;
    }

    const notifications = await saveGroupNotifications(connection, {
      chatId: targetChatId,
      type: "ASSIGNMENT",
      recipients: [studentId],
      assignmentId: aid,
      body: `${term.singular} rejected (${authRow.TITLE}): ${rejectionNote.slice(0, 120)}`,
    });

    await connection.commit();

    try {
      postRoom(getIO(), targetChatId, recipientsForEmit).emit(
        "receive_message",
        chatMessage,
      );
      await notifyChatListChanged(connection, targetChatId);
    } catch (socketErr) {
      console.warn("Rejection broadcast warning:", socketErr.message);
    }

    dispatchGroupNotifications(notifications);

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        rejected: true,
        mode,
        submissionId: sid,
        assignmentId: aid,
        status: "REJECTED",
        rejectionNote,
        rejectedBy: Number(userId),
        chatId: targetChatId,
        chatMessage,
      }),
    );
  } catch (err) {
    console.error("Reject Submission Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch (e) {}
    }
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to reject submission" }));
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (e) {}
    }
  }
}
