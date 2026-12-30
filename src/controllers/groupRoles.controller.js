import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { getIO, notifyChatListChanged } from "../socket/socket.js";
import { markDatabaseError } from "../utils/database-error.js";
import {
  emitGroupActivity,
  getUserDisplayName,
  insertGroupActivity,
} from "../utils/systemActivity.js";
import {
  DEFAULT_MEMBER_PERMISSIONS,
  getMemberPermissions,
  GroupRoleError,
  mapRolePermissions,
  normalizeAllowRestrictedSend,
  normalizePermissions,
  respondRoleError,
  validateRoleIdentity,
} from "../utils/groupRoles.js";

// defaults to silent when the caller omits the flag, while honoring explicit false
function parseSilentFlag(req) {
  const raw =
    req?.body?.silent !== undefined
      ? req.body.silent
      : req?.query?.silent !== undefined
        ? req.query.silent
        : readQueryFlag(req);
  if (raw === undefined || raw === null) return true;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "") return true;
    return normalized !== "false" && normalized !== "0";
  }
  return raw !== false && raw !== 0;
}

function readQueryFlag(req) {
  if (!req?.url) return undefined;
  try {
    const value = new URL(req.url, "http://localhost").searchParams.get(
      "silent",
    );
    return value === null ? undefined : value;
  } catch {
    return undefined;
  }
}

function emitRolesUpdated(chatId) {
  try {
    getIO().to(`chat_${chatId}`).emit("group_roles_updated", { chatId });
  } catch (error) {
    console.warn("Group roles broadcast failed:", error.message);
  }
}

function serializeRole(row) {
  return {
    id: row.ROLE_ID,
    name: row.NAME,
    color: row.COLOR,
    permissions: mapRolePermissions(row),
    allowRestrictedSend: row.ALLOW_RESTRICTED_SEND === "Y",
  };
}

// handles requests to list, create, edit, delete, or assign group roles
export async function handleGroupRoles(req, res, chatId, section, id) {
  const userId = req.user.userId;
  const { name, color, permissions, allowRestrictedSend, roleIds } =
    req.body || {};
  const silent = parseSilentFlag(req);
  let connection;
  try {
    connection = await getConnection();
    const options = { outFormat: oracledb.OUT_FORMAT_OBJECT };
    const {
      rows: [viewer],
    } = await connection.execute(
      `SELECT cm.ROLE FROM CHAT_MEMBER cm JOIN CHAT c ON c.CHAT_ID = cm.CHAT_ID
       WHERE cm.CHAT_ID = :chatId AND cm.USER_ID = :userId
         AND cm.LEFT_AT IS NULL AND c.CHAT_TYPE = 'GROUP'`,
      { chatId, userId },
      options,
    );
    if (!viewer) {
      throw new GroupRoleError(403, "Group role access denied.");
    }
    if (req.method !== "GET" && viewer.ROLE !== "ADMIN") {
      const perms = await getMemberPermissions(
        connection,
        chatId,
        userId,
        viewer.ROLE,
      );
      if (!perms.canManageRoles) {
        throw new GroupRoleError(403, "Group role access denied.");
      }
    }

    let result = {};
    if (req.method === "GET") {
      const {
        rows: [meta],
      } = await connection.execute(
        `SELECT RESTRICT_MESSAGING FROM GROUP_METADATA WHERE CHAT_ID = :chatId`,
        { chatId },
        options,
      );
      const { rows } = await connection.execute(
        `SELECT ROLE_ID, NAME, COLOR, CAN_VIEW_SUBMISSIONS, CAN_SEND_MESSAGES,
                CAN_MANAGE_TASKS, CAN_MANAGE_ROLES, CAN_MANAGE_MEMBERS,
                ALLOW_RESTRICTED_SEND
         FROM GROUP_ROLE
         WHERE CHAT_ID = :chatId
         ORDER BY LOWER(NAME)`,
        { chatId },
        options,
      );
      const { rows: members } = await connection.execute(
        `SELECT cmr.USER_ID, cmr.ROLE_ID
         FROM CHAT_MEMBER_ROLE cmr
         JOIN CHAT_MEMBER cm
           ON cm.CHAT_ID = cmr.CHAT_ID AND cm.USER_ID = cmr.USER_ID
         WHERE cmr.CHAT_ID = :chatId AND cm.LEFT_AT IS NULL
         ORDER BY cmr.USER_ID, cmr.ROLE_ID`,
        { chatId },
        options,
      );
      const assignments = {};
      for (const row of members) {
        if (!assignments[row.USER_ID]) assignments[row.USER_ID] = [];
        assignments[row.USER_ID].push(row.ROLE_ID);
      }
      result = {
        roles: rows.map(serializeRole),
        assignments,
        restrictMessaging: meta?.RESTRICT_MESSAGING === "Y",
      };
    } else if (section === "member") {
      if (!Array.isArray(roleIds)) {
        throw new GroupRoleError(400, "Provide roleIds as an array.");
      }
      const uniqueRoleIds = [...new Set(roleIds)];
      for (const roleId of uniqueRoleIds) {
        if (!Number.isSafeInteger(roleId) || roleId < 1) {
          throw new GroupRoleError(400, "Choose valid group roles.");
        }
      }

      const { rows: targetRows } = await connection.execute(
        `SELECT USER_ID FROM CHAT_MEMBER
         WHERE CHAT_ID = :chatId AND USER_ID = :id AND LEFT_AT IS NULL FOR UPDATE`,
        { chatId, id },
        { ...options, autoCommit: false },
      );
      if (!targetRows.length) {
        throw new GroupRoleError(404, "Member is unavailable.");
      }

      if (uniqueRoleIds.length > 0) {
        const binds = { chatId };
        const placeholders = uniqueRoleIds.map((roleId, idx) => {
          binds[`role${idx}`] = roleId;
          return `:role${idx}`;
        });
        const { rows: validRoles } = await connection.execute(
          `SELECT ROLE_ID FROM GROUP_ROLE
           WHERE CHAT_ID = :chatId AND ROLE_ID IN (${placeholders.join(",")})`,
          binds,
          { ...options, autoCommit: false },
        );
        if (validRoles.length !== uniqueRoleIds.length) {
          throw new GroupRoleError(404, "One or more roles are unavailable.");
        }
      }

      const { rows: prevRoleRows } = await connection.execute(
        `SELECT ROLE_ID FROM CHAT_MEMBER_ROLE WHERE CHAT_ID = :chatId AND USER_ID = :id`,
        { chatId, id },
        { ...options, autoCommit: false },
      );
      const prevIds = prevRoleRows.map((row) => Number(row.ROLE_ID));
      const prevSet = new Set(prevIds);
      const nextSet = new Set(uniqueRoleIds);
      const addedRoleIds = uniqueRoleIds.filter((roleId) => !prevSet.has(roleId));
      const removedRoleIds = prevIds.filter((roleId) => !nextSet.has(roleId));

      // replace the member's entire role set atomically
      await connection.execute(
        `DELETE FROM CHAT_MEMBER_ROLE WHERE CHAT_ID = :chatId AND USER_ID = :id`,
        { chatId, id },
        { autoCommit: false },
      );
      if (uniqueRoleIds.length > 0) {
        await connection.executeMany(
          `INSERT INTO CHAT_MEMBER_ROLE (CHAT_ID, USER_ID, ROLE_ID)
           VALUES (:chatId, :userId, :roleId)`,
          uniqueRoleIds.map((roleId) => ({ chatId, userId: id, roleId })),
          { autoCommit: false },
        );
      }

      const activities = [];
      if (!silent && (addedRoleIds.length > 0 || removedRoleIds.length > 0)) {
        const changedIds = [...addedRoleIds, ...removedRoleIds];
        const roleBinds = { chatId };
        const rolePlaceholders = changedIds.map((roleId, idx) => {
          roleBinds[`cr${idx}`] = roleId;
          return `:cr${idx}`;
        });
        const { rows: roleNameRows } = await connection.execute(
          `SELECT ROLE_ID, NAME FROM GROUP_ROLE
           WHERE CHAT_ID = :chatId AND ROLE_ID IN (${rolePlaceholders.join(",")})`,
          roleBinds,
          { ...options, autoCommit: false },
        );
        const roleNames = new Map(
          roleNameRows.map((row) => [Number(row.ROLE_ID), row.NAME]),
        );
        const actorName = await getUserDisplayName(connection, userId);
        const memberName = await getUserDisplayName(connection, id);

        for (const roleId of addedRoleIds) {
          const roleName = roleNames.get(roleId);
          if (!roleName) continue;
          activities.push(
            await insertGroupActivity(connection, {
              chatId,
              senderId: userId,
              text: `${actorName} assigned ${roleName} to ${memberName}.`,
              excludeUserId: userId,
            }),
          );
        }
        for (const roleId of removedRoleIds) {
          const roleName = roleNames.get(roleId);
          if (!roleName) continue;
          activities.push(
            await insertGroupActivity(connection, {
              chatId,
              senderId: userId,
              text: `${actorName} removed ${roleName} from ${memberName}.`,
              excludeUserId: userId,
            }),
          );
        }
      }

      await connection.commit();
      emitRolesUpdated(chatId);
      if (activities.length > 0) {
        for (const activity of activities) {
          emitGroupActivity(chatId, activity);
        }
        await notifyChatListChanged(connection, chatId);
      }
      result = { userId: id, roleIds: uniqueRoleIds };
    } else if (req.method === "DELETE") {
      if (!Number.isSafeInteger(id) || id < 1) {
        throw new GroupRoleError(400, "Choose a valid role.");
      }
      const { rows: roleRows } = await connection.execute(
        `SELECT NAME FROM GROUP_ROLE WHERE CHAT_ID = :chatId AND ROLE_ID = :id FOR UPDATE`,
        { chatId, id },
        { ...options, autoCommit: false },
      );
      const roleRow = roleRows[0];
      if (!roleRow) {
        await connection.rollback();
        throw new GroupRoleError(404, "Role is unavailable.");
      }
      // ON DELETE CASCADE clears CHAT_MEMBER_ROLE while leaving CHAT_MEMBER intact
      await connection.execute(
        `DELETE FROM GROUP_ROLE WHERE CHAT_ID = :chatId AND ROLE_ID = :id`,
        { chatId, id },
        { autoCommit: false },
      );
      let activity = null;
      if (!silent) {
        const actorName = await getUserDisplayName(connection, userId);
        activity = await insertGroupActivity(connection, {
          chatId,
          senderId: userId,
          text: `${actorName} deleted the role ${roleRow.NAME}.`,
          excludeUserId: userId,
        });
      }
      await connection.commit();
      emitRolesUpdated(chatId);
      if (activity) {
        emitGroupActivity(chatId, activity);
        await notifyChatListChanged(connection, chatId);
      }
      result = { deleted: true, roleId: id };
    } else if (id) {
      const { rows: existingRows } = await connection.execute(
        `SELECT ROLE_ID, NAME, COLOR, CAN_VIEW_SUBMISSIONS, CAN_SEND_MESSAGES,
                CAN_MANAGE_TASKS, CAN_MANAGE_ROLES, CAN_MANAGE_MEMBERS,
                ALLOW_RESTRICTED_SEND
         FROM GROUP_ROLE
         WHERE CHAT_ID = :chatId AND ROLE_ID = :id`,
        { chatId, id },
        options,
      );
      const existing = existingRows[0];
      if (!existing) throw new GroupRoleError(404, "Role is unavailable.");

      const identity = validateRoleIdentity(name, color, existing);
      const { permissions: nextPerms, flags } = normalizePermissions(
        permissions,
        mapRolePermissions(existing),
      );
      const {
        allowRestrictedSend: nextAllowRestricted,
        flag: allowRestrictedFlag,
      } = normalizeAllowRestrictedSend(
        allowRestrictedSend,
        existing.ALLOW_RESTRICTED_SEND === "Y",
      );
      await connection.execute(
        `UPDATE GROUP_ROLE
         SET NAME = :name,
             COLOR = :color,
             CAN_VIEW_SUBMISSIONS = :CAN_VIEW_SUBMISSIONS,
             CAN_SEND_MESSAGES = :CAN_SEND_MESSAGES,
             CAN_MANAGE_TASKS = :CAN_MANAGE_TASKS,
             CAN_MANAGE_ROLES = :CAN_MANAGE_ROLES,
             CAN_MANAGE_MEMBERS = :CAN_MANAGE_MEMBERS,
             ALLOW_RESTRICTED_SEND = :ALLOW_RESTRICTED_SEND
         WHERE CHAT_ID = :chatId AND ROLE_ID = :id`,
        {
          chatId,
          id,
          ...identity,
          ...flags,
          ALLOW_RESTRICTED_SEND: allowRestrictedFlag,
        },
        { autoCommit: true },
      );
      emitRolesUpdated(chatId);
      result = {
        role: {
          id,
          ...identity,
          permissions: nextPerms,
          allowRestrictedSend: nextAllowRestricted,
        },
      };
    } else {
      const identity = validateRoleIdentity(name, color);
      const { permissions: nextPerms, flags } = normalizePermissions(
        permissions,
        DEFAULT_MEMBER_PERMISSIONS,
      );
      const {
        allowRestrictedSend: nextAllowRestricted,
        flag: allowRestrictedFlag,
      } = normalizeAllowRestrictedSend(allowRestrictedSend, false);
      const insertResult = await connection.execute(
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
          ...identity,
          ...flags,
          ALLOW_RESTRICTED_SEND: allowRestrictedFlag,
          roleId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        },
        { autoCommit: true },
      );
      emitRolesUpdated(chatId);
      result = {
        role: {
          id: insertResult.outBinds.roleId[0],
          ...identity,
          permissions: nextPerms,
          allowRestrictedSend: nextAllowRestricted,
        },
      };
    }

    res.writeHead(req.method === "POST" ? 201 : 200, {
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify(result));
  } catch (error) {
    if (connection && section === "member") {
      try {
        await connection.rollback();
      } catch {}
    }
    if (respondRoleError(res, error)) return;
    if (error.errorNum === 1) {
      respondRoleError(
        res,
        new GroupRoleError(409, "A role with that name already exists."),
      );
      return;
    }
    console.error("Group role request failed:", error.message);
    markDatabaseError(res, error);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Could not update group roles." }));
  } finally {
    await connection?.close();
  }
}
