import { createHash, randomUUID } from "node:crypto";
import { getConnection } from "../config/database.js";
import { generateToken } from "../utils/jwt.js";

// builds the socket room name for a device session
export const linkedDeviceRoom = (id) => `linked_device_${id}`;

// runs a device operation and releases its database connection
async function withConnection(task) {
  const connection = await getConnection();
  try {
    return await task(connection);
  } finally {
    await connection.close();
  }
}

// maps a device session row to response fields
function deviceFields(req) {
  const name = req.body?.deviceName;
  const details = req.headers["user-agent"];
  return {
    name:
      typeof name === "string" && name.trim()
        ? name.trim().slice(0, 80)
        : "Signed-in device",
    details:
      typeof details === "string" && details.trim()
        ? details.trim().slice(0, 256)
        : null,
  };
}

// creates device session
export async function createDeviceSession(connection, req, userId, username) {
  const id = randomUUID();
  await connection.execute(
    `INSERT INTO LINKED_DEVICE (LINK_ID, USER_ID, DEVICE_NAME, DEVICE_DETAILS, LINKED_AT, EXPIRES_AT)
     VALUES (:id, :userId, :name, :details, SYSTIMESTAMP, SYSTIMESTAMP + INTERVAL '7' DAY)`,
    { id, userId, ...deviceFields(req) },
    { autoCommit: false },
  );
  return generateToken({ userId, username, deviceSessionId: id });
}

// resolves device session
export function resolveDeviceSession(claims, token) {
  const explicitId = claims.deviceSessionId || claims.linkedDeviceId;
  if (explicitId) return { id: explicitId, legacy: false };
  // existing sessions keep their original expiration and a stable revocation record
  const digest = createHash("sha256").update(token).digest("hex");
  const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  return { id, legacy: true };
}

// authorizes device session
export async function authorizeDeviceSession(claims, token, req) {
  const { id, legacy } = resolveDeviceSession(claims, token);
  const userId = claims.userId || claims.id;
  if (!Number.isFinite(claims.exp) || !userId) return null;
  return withConnection(async (connection) => {
    const { rows } = await connection.execute(
      `SELECT CASE WHEN REVOKED_AT IS NULL AND EXPIRES_AT > SYSTIMESTAMP
                         AND LINKED_AT IS NOT NULL THEN 1 ELSE 0 END AS ACTIVE
       FROM LINKED_DEVICE WHERE LINK_ID = :id AND USER_ID = :userId`,
      { id, userId },
    );
    if (rows.length) return rows[0].ACTIVE === 1 ? id : null;
    if (!legacy) return null;
    try {
      await connection.execute(
        `INSERT INTO LINKED_DEVICE (LINK_ID, USER_ID, DEVICE_NAME, DEVICE_DETAILS, LINKED_AT, EXPIRES_AT)
         VALUES (:id, :userId, :name, :details, SYSTIMESTAMP,
                 FROM_TZ(TIMESTAMP '1970-01-01 00:00:00', '+00:00') + NUMTODSINTERVAL(:expiry, 'SECOND'))`,
        { id, userId, expiry: claims.exp, ...deviceFields(req) },
      );
      return id;
    } catch (error) {
      if (error.errorNum !== 1) throw error;
      // simultaneous requests may register the same pre-existing session
      const { rows } = await connection.execute(
        `SELECT 1 FROM LINKED_DEVICE WHERE LINK_ID = :id AND USER_ID = :userId
          AND REVOKED_AT IS NULL AND EXPIRES_AT > SYSTIMESTAMP AND LINKED_AT IS NOT NULL`,
        { id, userId },
      );
      return rows.length ? id : null;
    }
  });
}

// lists linked devices
export function listLinkedDevices(userId) {
  return withConnection(async (connection) => {
    const { rows } = await connection.execute(
      `SELECT LINK_ID AS "id", DEVICE_NAME AS "name", DEVICE_DETAILS AS "details",
              LINKED_AT AS "linkedAt", EXPIRES_AT AS "expiresAt"
       FROM LINKED_DEVICE WHERE USER_ID = :userId AND EXPIRES_AT > SYSTIMESTAMP
         AND REVOKED_AT IS NULL AND LINKED_AT IS NOT NULL
       ORDER BY LINKED_AT DESC`,
      { userId },
    );
    return rows;
  });
}

// removes linked device
export function removeLinkedDevice(userId, id) {
  return withConnection((connection) =>
    connection.execute(
      `UPDATE LINKED_DEVICE SET REVOKED_AT = SYSTIMESTAMP WHERE LINK_ID = :id
         AND USER_ID = :userId AND REVOKED_AT IS NULL`,
      { id, userId },
    ),
  );
}
