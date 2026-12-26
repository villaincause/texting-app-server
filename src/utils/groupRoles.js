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
       AND (cm.CUSTOM_ROLE_ID = r.ROLE_ID OR cm.USER_ID = :userId)`,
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
