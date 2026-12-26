import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { markDatabaseError } from "../utils/database-error.js";
import { GroupRoleError, respondRoleError } from "../utils/groupRoles.js";

// handles requests to list or change group roles
export async function handleGroupRoles(req, res, chatId, section, id) {
  const userId = req.user.userId;
  const { name, color, roleId } = req.body || {};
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
    if (
      !viewer ||
      (req.method !== "GET" && !["ADMIN", "OWNER"].includes(viewer.ROLE))
    ) {
      throw new GroupRoleError(403, "Group role access denied.");
    }

    let result = {};
    if (req.method === "GET") {
      const { rows } = await connection.execute(
        `SELECT ROLE_ID, NAME, COLOR FROM GROUP_ROLE WHERE CHAT_ID = :chatId ORDER BY NAME`,
        { chatId },
        options,
      );
      const { rows: members } = await connection.execute(
        `SELECT USER_ID, CUSTOM_ROLE_ID FROM CHAT_MEMBER
         WHERE CHAT_ID = :chatId AND LEFT_AT IS NULL AND CUSTOM_ROLE_ID IS NOT NULL`,
        { chatId },
        options,
      );
      result = {
        roles: rows.map((row) => ({
          id: row.ROLE_ID,
          name: row.NAME,
          color: row.COLOR,
        })),
        assignments: Object.fromEntries(
          members.map((row) => [row.USER_ID, row.CUSTOM_ROLE_ID]),
        ),
      };
    } else if (section === "member") {
      if (roleId !== null && (!Number.isSafeInteger(roleId) || roleId < 1)) {
        throw new GroupRoleError(400, "Choose a valid role.");
      }
      const { rowsAffected } = await connection.execute(
        `UPDATE CHAT_MEMBER cm SET CUSTOM_ROLE_ID = :roleId
         WHERE cm.CHAT_ID = :chatId AND cm.USER_ID = :id AND cm.LEFT_AT IS NULL
           AND (:roleId IS NULL OR EXISTS (SELECT 1 FROM GROUP_ROLE r
             WHERE r.CHAT_ID = cm.CHAT_ID AND r.ROLE_ID = :roleId))`,
        { chatId, id, roleId },
        { autoCommit: true },
      );
      if (!rowsAffected)
        throw new GroupRoleError(404, "Member or role is unavailable.");
    } else {
      const trimmed = typeof name === "string" ? name.trim() : "";
      if (
        !trimmed ||
        Array.from(trimmed).length > 40 ||
        typeof color !== "string" ||
        !/^#[0-9a-f]{6}$/i.test(color)
      ) {
        throw new GroupRoleError(
          400,
          "Enter a role name up to 40 characters and a hex color.",
        );
      }
      const binds = { chatId, name: trimmed, color: color.toUpperCase() };
      const { rowsAffected } = await connection.execute(
        id
          ? `UPDATE GROUP_ROLE SET NAME = :name, COLOR = :color WHERE CHAT_ID = :chatId AND ROLE_ID = :id`
          : `INSERT INTO GROUP_ROLE (CHAT_ID, NAME, COLOR) VALUES (:chatId, :name, :color)`,
        id ? { ...binds, id } : binds,
        { autoCommit: true },
      );
      if (!rowsAffected) throw new GroupRoleError(404, "Role is unavailable.");
    }
    res.writeHead(req.method === "POST" ? 201 : 200, {
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify(result));
  } catch (error) {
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
