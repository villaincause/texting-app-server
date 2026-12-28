import oracledb from "oracledb";

// builds the filter for eligible group members
export function audienceFilter(type, postId, userId = ":userId") {
  const match = `audience.POST_TYPE = '${type}' AND audience.POST_ID = ${postId}`;
  return `(NOT EXISTS (SELECT 1 FROM GROUP_POST_AUDIENCE audience WHERE ${match})
    OR EXISTS (SELECT 1 FROM GROUP_POST_AUDIENCE audience WHERE ${match}
      AND audience.USER_ID = ${userId}))`;
}

export class GroupRoleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const ROLE_PERMISSION_COLUMNS = [
  ["canViewSubmissions", "CAN_VIEW_SUBMISSIONS", false],
  ["canSendMessages", "CAN_SEND_MESSAGES", true],
  ["canManageTasks", "CAN_MANAGE_TASKS", false],
  ["canManageRoles", "CAN_MANAGE_ROLES", false],
  ["canManageMembers", "CAN_MANAGE_MEMBERS", false],
];

export const DEFAULT_MEMBER_PERMISSIONS = Object.freeze({
  canViewSubmissions: false,
  canSendMessages: true,
  canManageTasks: false,
  canManageRoles: false,
  canManageMembers: false,
});

export const ALL_PERMISSIONS = Object.freeze({
  canViewSubmissions: true,
  canSendMessages: true,
  canManageTasks: true,
  canManageRoles: true,
  canManageMembers: true,
});

// maps a GROUP_ROLE row's Y/N permission columns to booleans
export function mapRolePermissions(row) {
  const permissions = {};
  for (const [key, column, fallback] of ROLE_PERMISSION_COLUMNS) {
    const value = row?.[column];
    permissions[key] =
      value === "Y" ? true : value === "N" ? false : Boolean(fallback);
  }
  return permissions;
}

// validates optional permission booleans against a fallback object
export function normalizePermissions(input, fallback) {
  const source = input && typeof input === "object" ? input : {};
  const permissions = {};
  const flags = {};
  for (const [key, column, defaultValue] of ROLE_PERMISSION_COLUMNS) {
    const raw = source[key];
    if (raw !== undefined && typeof raw !== "boolean") {
      throw new GroupRoleError(400, `Invalid permission value for ${key}.`);
    }
    const base =
      fallback && typeof fallback[key] === "boolean"
        ? fallback[key]
        : defaultValue;
    const resolved = raw === undefined ? base : raw;
    permissions[key] = resolved;
    flags[column] = resolved ? "Y" : "N";
  }
  return { permissions, flags };
}

// validates role name and opaque hex color
export function validateRoleIdentity(name, color, fallback) {
  const trimmed =
    name === undefined
      ? fallback?.NAME
      : typeof name === "string"
        ? name.trim()
        : "";
  const resolvedColor =
    color === undefined
      ? fallback?.COLOR
      : typeof color === "string"
        ? color
        : "";
  if (
    !trimmed ||
    Array.from(trimmed).length > 40 ||
    typeof resolvedColor !== "string" ||
    !/^#[0-9a-f]{6}$/i.test(resolvedColor)
  ) {
    throw new GroupRoleError(
      400,
      "Enter a role name up to 40 characters and a hex color.",
    );
  }
  return { name: trimmed, color: resolvedColor.toUpperCase() };
}

// validates optional allowRestrictedSend flag against a boolean fallback
export function normalizeAllowRestrictedSend(raw, fallback = false) {
  if (raw === undefined) {
    const value = Boolean(fallback);
    return { allowRestrictedSend: value, flag: value ? "Y" : "N" };
  }
  if (typeof raw !== "boolean") {
    throw new GroupRoleError(
      400,
      "Invalid value for allowRestrictedSend.",
    );
  }
  return { allowRestrictedSend: raw, flag: raw ? "Y" : "N" };
}

// validates optional display-only admin title
export function normalizeAdminTitle(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new GroupRoleError(400, "Invalid admin title.");
  }
  const trimmed = raw.trim();
  if (Array.from(trimmed).length > 40) {
    throw new GroupRoleError(400, "Admin title must be 40 characters or fewer.");
  }
  return trimmed || null;
}

const isFlagYes = (value) => value === "Y" || value === true;

// evaluates the group send-permission rule from role, restriction flag, and assigned roles
export function evaluateGroupSendPermission({
  role,
  restrictMessaging,
  assignedRoles = [],
}) {
  if (role === "ADMIN") return true;
  const restricted = isFlagYes(restrictMessaging);
  if (restricted) {
    return assignedRoles.some(
      (r) =>
        isFlagYes(r.ALLOW_RESTRICTED_SEND ?? r.allowRestrictedSend) &&
        isFlagYes(
          r.CAN_SEND_MESSAGES ??
            r.permissions?.canSendMessages ??
            r.canSendMessages,
        ),
    );
  }
  if (assignedRoles.length === 0) return true;
  return assignedRoles.some((r) =>
    isFlagYes(
      r.CAN_SEND_MESSAGES ??
        r.permissions?.canSendMessages ??
        r.canSendMessages,
    ),
  );
}

// checks whether a group member may send messages under current group restrictions
export async function canMemberSendInGroup(
  connection,
  chatId,
  userId,
  role,
  restrictMessagingOverride,
) {
  if (role === "ADMIN") return true;

  let restrictMessaging = restrictMessagingOverride;
  if (restrictMessaging === undefined) {
    const {
      rows: [meta],
    } = await connection.execute(
      "SELECT RESTRICT_MESSAGING FROM GROUP_METADATA WHERE CHAT_ID = :chatId",
      { chatId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    restrictMessaging = meta?.RESTRICT_MESSAGING ?? "N";
  }

  const { rows: assignedRoles } = await connection.execute(
    `SELECT r.CAN_SEND_MESSAGES, r.ALLOW_RESTRICTED_SEND
     FROM CHAT_MEMBER_ROLE cmr
     JOIN GROUP_ROLE r ON r.CHAT_ID = cmr.CHAT_ID AND r.ROLE_ID = cmr.ROLE_ID
     WHERE cmr.CHAT_ID = :chatId AND cmr.USER_ID = :userId`,
    { chatId, userId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );

  return evaluateGroupSendPermission({
    role,
    restrictMessaging,
    assignedRoles,
  });
}

// computes additive OR permissions across all roles assigned to a member
export async function getMemberPermissions(connection, chatId, userId, role) {
  if (role === "ADMIN") return { ...ALL_PERMISSIONS };
  const { rows } = await connection.execute(
    `SELECT r.CAN_VIEW_SUBMISSIONS, r.CAN_SEND_MESSAGES, r.CAN_MANAGE_TASKS,
            r.CAN_MANAGE_ROLES, r.CAN_MANAGE_MEMBERS
     FROM CHAT_MEMBER_ROLE cmr
     JOIN GROUP_ROLE r ON r.CHAT_ID = cmr.CHAT_ID AND r.ROLE_ID = cmr.ROLE_ID
     WHERE cmr.CHAT_ID = :chatId AND cmr.USER_ID = :userId`,
    { chatId, userId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  if (!rows.length) return { ...DEFAULT_MEMBER_PERMISSIONS };
  const merged = {
    canViewSubmissions: false,
    canSendMessages: false,
    canManageTasks: false,
    canManageRoles: false,
    canManageMembers: false,
  };
  for (const row of rows) {
    const perms = mapRolePermissions(row);
    for (const [key] of ROLE_PERMISSION_COLUMNS) {
      if (perms[key]) merged[key] = true;
    }
  }
  return merged;
}

// blocks leaving, self-removing, or demoting the sole active ADMIN in a multi-member group
export async function checkSoleAdminGuard(
  connection,
  options,
  chatId,
  targetUserId,
) {
  const { rows } = await connection.execute(
    `SELECT USER_ID, ROLE
     FROM CHAT_MEMBER
     WHERE CHAT_ID = :chatId AND LEFT_AT IS NULL
     FOR UPDATE`,
    { chatId },
    options,
  );
  const totalMembers = rows.length;
  const adminCount = rows.filter((row) => row.ROLE === "ADMIN").length;
  const target = rows.find((row) => Number(row.USER_ID) === Number(targetUserId));
  if (target?.ROLE === "ADMIN" && adminCount === 1 && totalMembers > 1) {
    return {
      status: 409,
      data: {
        error:
          "You are the only admin in this group. Promote another member to admin before leaving or stepping down.",
        code: "SOLE_ADMIN_CANNOT_LEAVE",
      },
    };
  }
  return null;
}

// resolves audience
export async function resolveAudience(connection, chatId, userId, roleId) {
  if (roleId == null) return null;
  if (!Number.isSafeInteger(roleId) || roleId < 1) {
    throw new GroupRoleError(400, "Choose a valid group role.");
  }

  const { rows } = await connection.execute(
    `SELECT cm.USER_ID
     FROM GROUP_ROLE r
     JOIN CHAT_MEMBER cm ON cm.CHAT_ID = r.CHAT_ID AND cm.LEFT_AT IS NULL
     WHERE r.CHAT_ID = :chatId AND r.ROLE_ID = :roleId
       AND (
         cm.USER_ID = :userId
         OR EXISTS (
           SELECT 1 FROM CHAT_MEMBER_ROLE cmr
           WHERE cmr.CHAT_ID = cm.CHAT_ID
             AND cmr.USER_ID = cm.USER_ID
             AND cmr.ROLE_ID = r.ROLE_ID
         )
       )`,
    { chatId, userId, roleId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  const recipients = rows.map((row) => Number(row.USER_ID));
  if (!recipients.includes(Number(userId))) {
    throw new GroupRoleError(400, "This role is unavailable in this group.");
  }
  if (recipients.length < 2) {
    throw new GroupRoleError(400, "This role has no other active members.");
  }
  return recipients;
}

// keep the original recipients when members change roles
export async function saveAudience(
  connection,
  chatId,
  postType,
  postId,
  recipients,
) {
  if (!recipients) return;
  await connection.executeMany(
    `INSERT INTO GROUP_POST_AUDIENCE (CHAT_ID, POST_TYPE, POST_ID, USER_ID)
     VALUES (:chatId, :postType, :postId, :userId)`,
    recipients.map((userId) => ({ chatId, postType, postId, userId })),
    { autoCommit: false },
  );
}

// looks up the selected recipients of a group post
export async function loadAudience(connection, postType, postId, chatId) {
  const { rows } = await connection.execute(
    `SELECT cm.USER_ID
     FROM GROUP_POST_AUDIENCE audience
     LEFT JOIN CHAT_MEMBER cm ON cm.CHAT_ID = :chatId
       AND cm.USER_ID = audience.USER_ID AND cm.LEFT_AT IS NULL
     WHERE audience.POST_TYPE = :postType AND audience.POST_ID = :postId`,
    { postType, postId, chatId },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  return rows.length
    ? rows.flatMap(({ USER_ID }) => (USER_ID == null ? [] : [Number(USER_ID)]))
    : null;
}

// builds the socket room name for a group post
export function postRoom(io, chatId, recipients) {
  if (recipients?.length === 0) return { emit() {} };
  return io.to(
    recipients ? recipients.map((id) => `user_${id}`) : `chat_${chatId}`,
  );
}

// returns role error
export function respondRoleError(res, error) {
  if (!(error instanceof GroupRoleError)) return false;
  res.writeHead(error.status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: error.message }));
  return true;
}
