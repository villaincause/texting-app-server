import {
  audienceFilter,
  DEFAULT_MEMBER_PERMISSIONS,
  getMemberPermissions,
  GroupRoleError,
  normalizeAdminTitle,
  normalizeAllowRestrictedSend,
  normalizePermissions,
  respondRoleError,
  validateRoleIdentity,
} from "../utils/groupRoles.js";
import { markDatabaseError } from "../utils/database-error.js";
import { notifyChatListChanged } from "../socket/socket.js";
import {
  emitGroupActivity,
  getUserDisplayName,
  insertGroupActivity,
} from "../utils/systemActivity.js";
import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import {
  canViewAssignmentSubmissions,
  handleCreateAssignment,
  handleSubmitAssignment,
} from "./info.controller.js";

// Helper for standard JSON responses
const sendResponse = (res, statusCode, data) => {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};

// Helper to safely extract field values regardless of array/object outFormat
const getRoleValue = (row) => {
  if (!row) return null;
  return row.ROLE || row.role || (Array.isArray(row) ? row[0] : null);
};

// 1. Create a Work or Study Group (with optional initial members, creatorTitle, roles, and assignments)
export const createGroup = async (req, res, body, userId) => {
  const {
    title,
    description,
    groupType,
    memberIds,
    creatorTitle,
    roles,
    memberRoleAssignments,
  } = body || {}; // groupType: 'WORK' or 'STUDY'

  if (!title || !groupType) {
    return sendResponse(res, 400, {
      error: "Group title and groupType are required",
    });
  }

  let normalizedCreatorTitle;
  let validatedRoles = [];
  let assignmentEntries = [];
  try {
    normalizedCreatorTitle = normalizeAdminTitle(creatorTitle);

    if (roles !== undefined) {
      if (!Array.isArray(roles)) {
        throw new GroupRoleError(400, "roles must be an array.");
      }
      const seenTempKeys = new Set();
      const seenNames = new Set();
      validatedRoles = roles.map((item) => {
        if (!item || typeof item !== "object") {
          throw new GroupRoleError(400, "Each role must be an object.");
        }
        const tempKey =
          typeof item.tempKey === "string" ? item.tempKey.trim() : "";
        if (!tempKey || tempKey.length > 64) {
          throw new GroupRoleError(
            400,
            "Each role must include a valid tempKey.",
          );
        }
        if (seenTempKeys.has(tempKey)) {
          throw new GroupRoleError(400, `Duplicate role tempKey: ${tempKey}.`);
        }
        seenTempKeys.add(tempKey);

        const identity = validateRoleIdentity(item.name, item.color);
        const lowerName = identity.name.toLowerCase();
        if (seenNames.has(lowerName)) {
          throw new GroupRoleError(
            400,
            `Duplicate role name: ${identity.name}.`,
          );
        }
        seenNames.add(lowerName);

        const { permissions, flags } = normalizePermissions(
          item.permissions,
          DEFAULT_MEMBER_PERMISSIONS,
        );
        const { allowRestrictedSend, flag: allowRestrictedFlag } =
          normalizeAllowRestrictedSend(item.allowRestrictedSend, false);
        return {
          tempKey,
          ...identity,
          permissions,
          flags,
          allowRestrictedSend,
          allowRestrictedFlag,
        };
      });
    }

    if (memberRoleAssignments !== undefined) {
      if (
        !memberRoleAssignments ||
        typeof memberRoleAssignments !== "object" ||
        Array.isArray(memberRoleAssignments)
      ) {
        throw new GroupRoleError(
          400,
          "memberRoleAssignments must be an object mapping userId to tempKey arrays.",
        );
      }
      const validTempKeys = new Set(validatedRoles.map((r) => r.tempKey));
      for (const [rawUserId, keys] of Object.entries(memberRoleAssignments)) {
        const targetId = Number(rawUserId);
        if (!Number.isSafeInteger(targetId) || targetId <= 0) {
          throw new GroupRoleError(
            400,
            `Invalid userId in memberRoleAssignments: ${rawUserId}.`,
          );
        }
        if (!Array.isArray(keys)) {
          throw new GroupRoleError(
            400,
            `Role assignments for user ${rawUserId} must be an array.`,
          );
        }
        const uniqueKeys = [...new Set(keys)];
        for (const key of uniqueKeys) {
          if (typeof key !== "string" || !validTempKeys.has(key)) {
            throw new GroupRoleError(
              400,
              `Unknown role tempKey in memberRoleAssignments: ${String(key)}.`,
            );
          }
        }
        if (uniqueKeys.length > 0) {
          assignmentEntries.push([targetId, uniqueKeys]);
        }
      }
    }
  } catch (err) {
    if (respondRoleError(res, err)) return;
    return sendResponse(res, 400, { error: err.message });
  }

  let conn;
  try {
    conn = await getConnection();

    // Insert into CHAT
    const chatResult = await conn.execute(
      `INSERT INTO CHAT (CHAT_TYPE, TITLE) 
       VALUES ('GROUP', :title) 
       RETURNING CHAT_ID INTO :chatId`,
      {
        title,
        chatId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
      },
      { autoCommit: false },
    );

    const chatId = chatResult.outBinds.chatId[0];

    // Insert into GROUP_METADATA
    await conn.execute(
      `INSERT INTO GROUP_METADATA (CHAT_ID, GROUP_TYPE, DESCRIPTION, CREATED_BY) 
       VALUES (:chatId, :groupType, :description, :userId)`,
      { chatId, groupType, description: description || null, userId },
      { autoCommit: false },
    );

    // Add creator as ADMIN in CHAT_MEMBER with optional visual-only ADMIN_TITLE
    await conn.execute(
      `INSERT INTO CHAT_MEMBER (CHAT_ID, USER_ID, ROLE, ADMIN_TITLE) 
       VALUES (:chatId, :userId, 'ADMIN', :adminTitle)`,
      { chatId, userId, adminTitle: normalizedCreatorTitle },
      { autoCommit: false },
    );

    const insertedMemberIds = new Set([Number(userId)]);

    // Add selected initial members (only from creator's registered CONTACTS, excluding creator)
    if (Array.isArray(memberIds) && memberIds.length > 0) {
      const uniqueMemberIds = [
        ...new Set(
          memberIds
            .map((id) => Number(id))
            .filter((id) => Number.isFinite(id) && id !== Number(userId)),
        ),
      ];

      for (const memberId of uniqueMemberIds) {
        const insertRes = await conn.execute(
          `INSERT INTO CHAT_MEMBER (CHAT_ID, USER_ID, ROLE)
           SELECT :chatId, :memberId, 'MEMBER'
           FROM DUAL
           WHERE EXISTS (
             SELECT 1 FROM CONTACTS WHERE USER_ID = :userId AND CONTACT_USER_ID = :memberId
           )
           AND NOT EXISTS (
             SELECT 1 FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :memberId
           )`,
          { chatId, memberId, userId },
          { autoCommit: false },
        );
        if (insertRes.rowsAffected > 0) {
          insertedMemberIds.add(memberId);
        }
      }
    }

    // Create custom roles and map tempKey -> generated ROLE_ID
    const tempKeyToRoleId = new Map();
    const createdRoles = [];
    for (const role of validatedRoles) {
      const roleResult = await conn.execute(
        `INSERT INTO GROUP_ROLE (
           CHAT_ID, NAME, COLOR, CAN_VIEW_SUBMISSIONS, CAN_SEND_MESSAGES,
           CAN_MANAGE_TASKS, CAN_MANAGE_ROLES, CAN_MANAGE_MEMBERS,
           ALLOW_RESTRICTED_SEND
         ) VALUES (
           :chatId, :name, :color, :CAN_VIEW_SUBMISSIONS, :CAN_SEND_MESSAGES,
           :CAN_MANAGE_TASKS, :CAN_MANAGE_ROLES, :CAN_MANAGE_MEMBERS,
           :ALLOW_RESTRICTED_SEND
         )
         RETURNING ROLE_ID INTO :roleId`,
        {
          chatId,
          name: role.name,
          color: role.color,
          ...role.flags,
          ALLOW_RESTRICTED_SEND: role.allowRestrictedFlag,
          roleId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        },
        { autoCommit: false },
      );
      const roleId = roleResult.outBinds.roleId[0];
      tempKeyToRoleId.set(role.tempKey, roleId);
      createdRoles.push({
        id: roleId,
        tempKey: role.tempKey,
        name: role.name,
        color: role.color,
        permissions: role.permissions,
        allowRestrictedSend: role.allowRestrictedSend,
      });
    }

    // Insert CHAT_MEMBER_ROLE rows only for members actually added to the group
    const roleRows = [];
    for (const [targetUserId, tempKeys] of assignmentEntries) {
      if (!insertedMemberIds.has(targetUserId)) continue;
      for (const tempKey of tempKeys) {
        const roleId = tempKeyToRoleId.get(tempKey);
        if (roleId != null) {
          roleRows.push({ chatId, userId: targetUserId, roleId });
        }
      }
    }
    if (roleRows.length > 0) {
      await conn.executeMany(
        `INSERT INTO CHAT_MEMBER_ROLE (CHAT_ID, USER_ID, ROLE_ID)
         VALUES (:chatId, :userId, :roleId)`,
        roleRows,
        { autoCommit: false },
      );
    }

    await conn.commit();
    return sendResponse(res, 201, {
      message: "Group created successfully",
      chatId,
      ...(createdRoles.length > 0 ? { roles: createdRoles } : {}),
    });
  } catch (err) {
    if (conn) await conn.rollback();
    if (err.errorNum === 1) {
      return sendResponse(res, 409, {
        error: "A role with that name already exists.",
      });
    }
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: err.message });
  } finally {
    if (conn) await conn.close();
  }
};

// 2. Add Member to Group (Restricted to requester's registered contacts)
export const addGroupMember = async (req, res, body, userId, chatId) => {
  const { targetUserId } = body;

  if (!targetUserId) {
    return sendResponse(res, 400, { error: "targetUserId is required" });
  }

  let conn;
  try {
    conn = await getConnection();

    // Check if requester is ADMIN or has canManageMembers permission
    const memberCheck = await conn.execute(
      `SELECT ROLE FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :userId AND LEFT_AT IS NULL`,
      [chatId, userId],
    );

    const userRole = getRoleValue(memberCheck.rows[0]);
    const perms = userRole
      ? await getMemberPermissions(conn, chatId, userId, userRole)
      : null;

    if (!memberCheck.rows.length || (userRole !== "ADMIN" && !perms?.canManageMembers)) {
      return sendResponse(res, 403, {
        error: "Forbidden: Only group admins can add members",
      });
    }

    // Verify targetUserId is in the requester's CONTACTS
    const contactCheck = await conn.execute(
      `SELECT 1 FROM CONTACTS WHERE USER_ID = :userId AND CONTACT_USER_ID = :targetUserId`,
      { userId, targetUserId },
    );

    if (!contactCheck.rows.length) {
      return sendResponse(res, 403, {
        error: "You can only add people from your saved contacts",
      });
    }

    const insertRes = await conn.execute(
      `INSERT INTO CHAT_MEMBER (CHAT_ID, USER_ID, ROLE)
       SELECT :chatId, :targetUserId, 'MEMBER'
       FROM DUAL
       WHERE NOT EXISTS (
         SELECT 1 FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :targetUserId
       )`,
      { chatId, targetUserId },
      { autoCommit: false },
    );

    let activity = null;
    if (insertRes.rowsAffected > 0) {
      const actorName = await getUserDisplayName(conn, userId);
      const memberName = await getUserDisplayName(conn, targetUserId);
      activity = await insertGroupActivity(conn, {
        chatId: Number(chatId),
        senderId: Number(userId),
        text: `${actorName} added ${memberName}.`,
        excludeUserId: Number(userId),
      });
    }

    await conn.commit();

    if (activity) {
      emitGroupActivity(Number(chatId), activity);
      await notifyChatListChanged(conn, Number(chatId));
    }

    return sendResponse(res, 200, { message: "Member added successfully" });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: err.message });
  } finally {
    if (conn) await conn.close();
  }
};

// 3. Create Assignment (Admin Only)
export const createAssignment = (req, res, body, userId, chatId) =>
  handleCreateAssignment({ ...req, body, userId }, res, chatId, {
    legacyDueDate: true,
  });

// 4. Submit Assignment (delegates to active handler for consistent validation & timeline notice)
export const submitAssignment = (req, res, body, userId, assignmentId) =>
  handleSubmitAssignment({ ...req, body, userId }, res, assignmentId);

// 5. Lock / Unlock Assignment (Admin Only)
export const toggleAssignmentLock = async (
  req,
  res,
  body,
  userId,
  assignmentId,
) => {
  const { isLocked } = body; // 'Y' or 'N'

  let conn;
  try {
    conn = await getConnection();

    // Check if user is admin or has canManageTasks permission for this assignment's group
    const adminCheck = await conn.execute(
      `SELECT cm.ROLE, cm.CHAT_ID
       FROM CHAT_MEMBER cm
       JOIN ASSIGNMENT a ON cm.CHAT_ID = a.CHAT_ID
       WHERE a.ASSIGNMENT_ID = :assignmentId AND cm.USER_ID = :userId
         AND cm.LEFT_AT IS NULL AND ${audienceFilter("ASSIGNMENT", "a.ASSIGNMENT_ID")}`,
      [assignmentId, userId],
    );

    const row = adminCheck.rows[0];
    const userRole = getRoleValue(row);
    const assignmentChatId = row?.CHAT_ID || (Array.isArray(row) ? row[1] : null);
    const perms =
      userRole && assignmentChatId
        ? await getMemberPermissions(conn, assignmentChatId, userId, userRole)
        : null;

    if (!adminCheck.rows.length || (userRole !== "ADMIN" && !perms?.canManageTasks)) {
      return sendResponse(res, 403, {
        error: "Forbidden: Only admins can lock/unlock assignments",
      });
    }

    await conn.execute(
      `UPDATE ASSIGNMENT SET IS_LOCKED = :isLocked, UPDATED_AT = CURRENT_TIMESTAMP WHERE ASSIGNMENT_ID = :assignmentId`,
      { isLocked, assignmentId },
      { autoCommit: true },
    );

    return sendResponse(res, 200, {
      message: `Assignment status updated to locked=${isLocked}`,
    });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: err.message });
  } finally {
    if (conn) await conn.close();
  }
};

// 6. Get All Submissions for an Assignment (Latest version per user)
export const getAssignmentSubmissions = async (
  req,
  res,
  userId,
  assignmentId,
) => {
  let conn;
  try {
    conn = await getConnection();

    const authRes = await conn.execute(
      `SELECT cm.ROLE, cm.CHAT_ID, a.CREATED_BY, a.SUBMISSION_VISIBILITY
       FROM ASSIGNMENT a
       JOIN CHAT_MEMBER cm ON a.CHAT_ID = cm.CHAT_ID
       WHERE a.ASSIGNMENT_ID = :assignmentId AND cm.USER_ID = :userId
         AND cm.LEFT_AT IS NULL AND ${audienceFilter("ASSIGNMENT", "a.ASSIGNMENT_ID")}`,
      { assignmentId, userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const authRow = authRes.rows[0];
    const allowed = authRow
      ? await canViewAssignmentSubmissions(conn, {
          chatId: authRow.CHAT_ID,
          assignmentId,
          userId,
          memberRole: authRow.ROLE,
          createdBy: authRow.CREATED_BY,
          submissionVisibility: authRow.SUBMISSION_VISIBILITY,
        })
      : false;
    if (!authRow || !allowed) {
      return sendResponse(res, 403, {
        error: "You do not have permission to view submissions for this assignment",
      });
    }

    const result = await conn.execute(
      `SELECT s.SUBMISSION_ID, s.ASSIGNMENT_ID, s.USER_ID, s.FILE_URL, s.FILE_NAME, 
              s.SUBMITTED_AT, s.VERSION_NUMBER, s.NOTE,
              s.SUBMITTED_IDENTIFIER, s.SUBMITTED_SECTION, s.SUBMITTED_DEPARTMENT,
              s.MESSAGE_ID, s.STATUS, s.REJECTION_NOTE, s.REJECTED_BY, s.REJECTED_AT,
              u.FULL_NAME, u.USERNAME
       FROM ASSIGNMENT_SUBMISSION s
       JOIN USERS u ON s.USER_ID = u.USER_ID
       WHERE s.ASSIGNMENT_ID = :assignmentId
         AND s.VERSION_NUMBER = (
           SELECT MAX(VERSION_NUMBER) 
           FROM ASSIGNMENT_SUBMISSION 
           WHERE ASSIGNMENT_ID = s.ASSIGNMENT_ID AND USER_ID = s.USER_ID
         )
       ORDER BY s.SUBMITTED_AT DESC`,
      [assignmentId],
    );

    return sendResponse(res, 200, { submissions: result.rows });
  } catch (err) {
    markDatabaseError(res, err);
    return sendResponse(res, 500, { error: err.message });
  } finally {
    if (conn) await conn.close();
  }
};
