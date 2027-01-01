import { markDatabaseError } from "../utils/database-error.js";
import bcrypt from "bcrypt";
import oracledb from "oracledb";
import { config } from "../config/env.js";
import { getConnection } from "../config/database.js";
import { getIO } from "../socket/socket.js";
import { visiblePhoneSql } from "../utils/phonePrivacy.js";
import { parseProfileUpdate } from "../utils/profileSettings.js";

// notify both participants when block status changes
function emitBlockUpdated(blockerId, blockedUserId, blocked) {
  try {
    const io = getIO();
    const payload = { blockerId, blockedUserId, blocked };
    io.to([`user_${blockerId}`, `user_${blockedUserId}`]).emit(
      "user_block_updated",
      payload,
    );
    io.to([`user_${blockerId}`, `user_${blockedUserId}`]).emit(
      "chat_list_changed",
    );
  } catch (err) {
    console.warn("Block socket broadcast warning:", err.message);
  }
}

// Get Registered Contacts Only (Scoped to current user's CONTACTS so non-contacts are never exposed)
export async function handleGetAllUsers(req, res) {
  const userId = req.user?.userId;

  if (!userId) {
    res.writeHead(401, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Unauthorized" }));
  }

  let connection;
  try {
    connection = await getConnection();

    const sql = `
      SELECT 
        u.USER_ID,
        u.USERNAME,
        u.EMAIL,
        ${visiblePhoneSql("u", "userId")} AS PHONE_NUMBER,
        NVL(c.SAVED_NAME, u.FULL_NAME) AS FULL_NAME,
        c.SAVED_NAME,
        u.PROFILE_PICTURE,
        u.BIO,
        u.ACCOUNT_STATUS,
        u.IS_ONLINE
      FROM CONTACTS c
      JOIN USERS u ON c.CONTACT_USER_ID = u.USER_ID
      WHERE c.USER_ID = :userId
      ORDER BY NVL(c.SAVED_NAME, NVL(u.FULL_NAME, u.USERNAME)) ASC
    `;

    const result = await connection.execute(
      sql,
      { userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const users = (result.rows || []).map((user) => ({
      userId: user.USER_ID,
      USER_ID: user.USER_ID,
      username: user.USERNAME,
      USERNAME: user.USERNAME,
      email: user.EMAIL,
      phoneNumber: user.PHONE_NUMBER,
      PHONE_NUMBER: user.PHONE_NUMBER,
      savedName: user.SAVED_NAME || null,
      SAVED_NAME: user.SAVED_NAME || null,
      fullName: user.FULL_NAME,
      FULL_NAME: user.FULL_NAME,
      profilePicture: user.PROFILE_PICTURE || null,
      PROFILE_PICTURE: user.PROFILE_PICTURE || null,
      bio: user.BIO || null,
      accountStatus: user.ACCOUNT_STATUS,
      isOnline: Boolean(user.IS_ONLINE),
    }));

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ users }));
  } catch (err) {
    console.error("Get All Users Error:", err);
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        error: "Failed to retrieve users",
        details: err.message,
      }),
    );
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {
        console.error("Connection close error:", err);
      }
    }
  }
}

// Get Target User Profile by ID (For ChatInfoPage / User Profile view)
export async function handleGetUserById(req, res, targetUserId) {
  if (!targetUserId) {
    res.writeHead(400);
    return res.end(JSON.stringify({ error: "User ID is required" }));
  }

  let connection;
  try {
    connection = await getConnection();

    const sql = `
      SELECT USER_ID, USERNAME, EMAIL, ${visiblePhoneSql("u", "viewerId")} AS PHONE_NUMBER,
             FULL_NAME, PROFILE_PICTURE, BIO, ACCOUNT_STATUS, IS_ONLINE, CREATED_AT, LAST_SEEN,
             CASE WHEN EXISTS (
               SELECT 1 FROM BLOCKED_USER b
               WHERE b.USER_ID = :viewerId AND b.BLOCKED_USER_ID = u.USER_ID
             ) THEN 1 ELSE 0 END AS BLOCKED_BY_ME,
             CASE WHEN EXISTS (
               SELECT 1 FROM BLOCKED_USER b
               WHERE b.USER_ID = u.USER_ID AND b.BLOCKED_USER_ID = :viewerId
             ) THEN 1 ELSE 0 END AS BLOCKED_BY_OTHER
      FROM USERS u
      WHERE USER_ID = :targetUserId
    `;

    const result = await connection.execute(
      sql,
      { targetUserId, viewerId: req.user.userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    if (!result.rows || result.rows.length === 0) {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: "User not found" }));
    }

    const user = result.rows[0];

    const formatDate = (val) => {
      if (!val) return null;
      const d = new Date(val);
      return isNaN(d.getTime()) ? String(val) : d.toISOString();
    };

    res.writeHead(200);
    return res.end(
      JSON.stringify({
        user: {
          userId: user.USER_ID,
          username: user.USERNAME,
          email: user.EMAIL,
          phoneNumber: user.PHONE_NUMBER,
          fullName: user.FULL_NAME,
          profilePicture: user.PROFILE_PICTURE || null,
          bio: user.BIO || null,
          accountStatus: user.ACCOUNT_STATUS,
          isOnline: Boolean(user.IS_ONLINE),
          blockedByMe: Boolean(user.BLOCKED_BY_ME),
          blockedByOther: Boolean(user.BLOCKED_BY_OTHER),
          createdAt: formatDate(user.CREATED_AT),
          lastSeen: formatDate(user.LAST_SEEN),
        },
      }),
    );
  } catch (err) {
    console.error("Get User By ID Error:", err);
    markDatabaseError(res, err);
    res.writeHead(500);
    return res.end(
      JSON.stringify({
        error: "Failed to retrieve user",
        details: err.message,
      }),
    );
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {
        console.error("Connection close error:", err);
      }
    }
  }
}

// Get Current User Profile
export async function handleGetProfile(req, res) {
  const userId = req.user?.userId;

  if (!userId) {
    res.writeHead(401);
    return res.end(JSON.stringify({ error: "Unauthorized" }));
  }

  let connection;
  try {
    connection = await getConnection();

    const sql = `
      SELECT USER_ID, USERNAME, EMAIL, PHONE_NUMBER, FULL_NAME, PHONE_VISIBILITY,
             CASE WHEN USERNAME_CHANGED_AT + INTERVAL '15' DAY > SYSTIMESTAMP
                  THEN USERNAME_CHANGED_AT + INTERVAL '15' DAY END AS NEXT_USERNAME_CHANGE,
             PROFILE_PICTURE, BIO, ACCOUNT_STATUS, CREATED_AT, LAST_SEEN,
             TO_CHAR(DATE_OF_BIRTH, 'YYYY-MM-DD') AS BIRTHDAY
      FROM USERS
      WHERE USER_ID = :userId
    `;

    const result = await connection.execute(
      sql,
      { userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    if (!result.rows || result.rows.length === 0) {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: "User not found" }));
    }

    const user = result.rows[0];

    const formatDate = (val) => {
      if (!val) return null;
      const d = new Date(val);
      return isNaN(d.getTime()) ? String(val) : d.toISOString();
    };

    res.writeHead(200);
    return res.end(
      JSON.stringify({
        user: {
          userId: user.USER_ID,
          username: user.USERNAME,
          email: user.EMAIL,
          phoneNumber: user.PHONE_NUMBER,
          fullName: user.FULL_NAME,
          profilePicture: user.PROFILE_PICTURE || null,
          bio: user.BIO || null,
          accountStatus: user.ACCOUNT_STATUS,
          phoneVisibility: user.PHONE_VISIBILITY,
          nextUsernameChange: formatDate(user.NEXT_USERNAME_CHANGE),
          birthday: user.BIRTHDAY || null,
          createdAt: formatDate(user.CREATED_AT),
          lastSeen: formatDate(user.LAST_SEEN),
        },
      }),
    );
  } catch (err) {
    console.error("Get Profile Error:", err);
    markDatabaseError(res, err);
    res.writeHead(500);
    return res.end(
      JSON.stringify({
        error: "Failed to retrieve profile",
        details: err.message,
      }),
    );
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {
        console.error("Connection close error:", err);
      }
    }
  }
}

// Update Current User Profile
export async function handleUpdateProfile(req, res) {
  const userId = req.user?.userId;

  if (!userId) {
    res.writeHead(401);
    return res.end(JSON.stringify({ error: "Unauthorized" }));
  }

  let values;
  try {
    values = parseProfileUpdate(req.body || {}, config.CLOUDINARY_CLOUD_NAME);
  } catch (error) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: error.message }));
  }

  let connection;
  try {
    connection = await getConnection();

    // check the cooldown in the write so concurrent requests cannot bypass it
    const sql = `
      UPDATE USERS
      SET FULL_NAME = COALESCE(:fullName, FULL_NAME),
          EMAIL = CASE WHEN :updateEmail = 1 THEN :email ELSE EMAIL END,
          USERNAME = CASE WHEN :username <> LOWER(USERNAME) THEN :username ELSE USERNAME END,
          USERNAME_CHANGED_AT = CASE WHEN :username <> LOWER(USERNAME)
                                     THEN SYSTIMESTAMP ELSE USERNAME_CHANGED_AT END,
          BIO = CASE WHEN :updateBio = 1 THEN :bio ELSE BIO END,
          PROFILE_PICTURE = COALESCE(:profilePicture, PROFILE_PICTURE),
          PHONE_VISIBILITY = COALESCE(:phoneVisibility, PHONE_VISIBILITY)
      WHERE USER_ID = :userId
        AND (:username IS NULL OR :username = LOWER(USERNAME) OR USERNAME_CHANGED_AT IS NULL
             OR USERNAME_CHANGED_AT + INTERVAL '15' DAY <= SYSTIMESTAMP)
    `;

    const result = await connection.execute(
      sql,
      { ...values, userId },
      { autoCommit: true },
    );

    if (result.rowsAffected === 0) {
      const account = await connection.execute(
        "SELECT 1 FROM USERS WHERE USER_ID = :userId",
        { userId },
      );
      const exists = account.rows.length > 0;
      res.writeHead(exists ? 409 : 404, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: exists
            ? "You can change your username once every 15 days."
            : "User not found",
        }),
      );
    }

    res.writeHead(200);
    return res.end(JSON.stringify({ message: "Profile updated successfully" }));
  } catch (err) {
    if (err.errorNum === 1) {
      res.writeHead(409, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "That email address or username is already in use.",
        }),
      );
    }
    console.error("Update Profile Error:", err.code || err.name);
    if (connection) {
      try {
        await connection.rollback();
      } catch (rErr) {
        console.error("Rollback error:", rErr);
      }
    }
    markDatabaseError(res, err);
    res.writeHead(500);
    return res.end(
      JSON.stringify({
        error: "Failed to update profile",
      }),
    );
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {
        console.error("Connection close error:", err);
      }
    }
  }
}

// blocks another user for the signed-in account
export async function handleBlockUser(req, res, targetId) {
  const userId = Number(req.user.userId);
  const blockedId = Number(targetId);
  if (
    !Number.isSafeInteger(blockedId) ||
    blockedId <= 0 ||
    blockedId === userId
  ) {
    res.writeHead(400);
    return res.end(JSON.stringify({ error: "Choose another user to block." }));
  }

  let connection;
  try {
    connection = await getConnection();
    const result = await connection.execute(
      `INSERT INTO BLOCKED_USER (USER_ID, BLOCKED_USER_ID)
       SELECT :userId, USER_ID FROM USERS WHERE USER_ID = :blockedId`,
      { userId, blockedId },
      { autoCommit: true },
    );
    if (result.rowsAffected) {
      emitBlockUpdated(userId, blockedId, true);
    }
    res.writeHead(result.rowsAffected ? 200 : 404);
    return res.end(
      JSON.stringify(
        result.rowsAffected ? { blocked: true } : { error: "User not found." },
      ),
    );
  } catch (error) {
    if (error.errorNum === 1) {
      res.writeHead(200);
      return res.end(JSON.stringify({ blocked: true }));
    }
    console.error("Block user failed:", error.message);
    markDatabaseError(res, error);
    res.writeHead(500);
    return res.end(JSON.stringify({ error: "Unable to block this user." }));
  } finally {
    if (connection) await connection.close().catch(console.error);
  }
}

// removes a block placed by the signed-in account
export async function handleUnblockUser(req, res, targetId) {
  const userId = Number(req.user.userId);
  const blockedId = Number(targetId);
  if (
    !Number.isSafeInteger(blockedId) ||
    blockedId <= 0 ||
    blockedId === userId
  ) {
    res.writeHead(400);
    return res.end(
      JSON.stringify({ error: "Choose another user to unblock." }),
    );
  }

  let connection;
  try {
    connection = await getConnection();
    const result = await connection.execute(
      `DELETE FROM BLOCKED_USER
       WHERE USER_ID = :userId AND BLOCKED_USER_ID = :blockedId`,
      { userId, blockedId },
      { autoCommit: true },
    );
    if (result.rowsAffected) {
      emitBlockUpdated(userId, blockedId, false);
    }
    res.writeHead(200);
    return res.end(JSON.stringify({ blocked: false }));
  } catch (error) {
    console.error("Unblock user failed:", error.message);
    markDatabaseError(res, error);
    res.writeHead(500);
    return res.end(JSON.stringify({ error: "Unable to unblock this user." }));
  } finally {
    if (connection) await connection.close().catch(console.error);
  }
}

// lists users blocked by the signed-in account
export async function handleGetBlockedUsers(req, res) {
  const userId = Number(req.user?.userId);
  if (!userId) {
    res.writeHead(401, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Unauthorized" }));
  }

  let connection;
  try {
    connection = await getConnection();
    const result = await connection.execute(
      `SELECT u.USER_ID, u.USERNAME, u.FULL_NAME, u.PROFILE_PICTURE
       FROM BLOCKED_USER b
       JOIN USERS u ON u.USER_ID = b.BLOCKED_USER_ID
       WHERE b.USER_ID = :userId
       ORDER BY NVL(u.FULL_NAME, u.USERNAME) ASC`,
      { userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const blockedUsers = (result.rows || []).map((row) => ({
      userId: row.USER_ID,
      username: row.USERNAME,
      fullName: row.FULL_NAME,
      profilePicture: row.PROFILE_PICTURE || null,
    }));

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ blockedUsers }));
  } catch (error) {
    console.error("Get blocked users failed:", error.message);
    markDatabaseError(res, error);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ error: "Unable to load blocked contacts." }),
    );
  } finally {
    if (connection) await connection.close().catch(console.error);
  }
}

// Change Current User Password
export async function handleChangePassword(req, res) {
  const userId = req.user?.userId;

  if (!userId) {
    res.writeHead(401, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Unauthorized" }));
  }

  const { currentPassword, newPassword } = req.body || {};

  if (typeof currentPassword !== "string" || currentPassword.length === 0) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Current password is required." }));
  }

  if (
    typeof newPassword !== "string" ||
    newPassword.length < 8 ||
    newPassword.length > 20
  ) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        error: "New password must be between 8 and 20 characters.",
      }),
    );
  }

  if (newPassword === currentPassword) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        error: "New password must be different from your current password.",
      }),
    );
  }

  let connection;
  try {
    connection = await getConnection();

    const result = await connection.execute(
      `SELECT USER_ID, PASSWORD_HASH, ACCOUNT_STATUS
       FROM USERS
       WHERE USER_ID = :userId`,
      { userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    if (!result.rows || result.rows.length === 0) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "User not found." }));
    }

    const user = result.rows[0];
    if (user.ACCOUNT_STATUS !== "ACTIVE") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "Account is deactivated or suspended." }),
      );
    }

    const isValid =
      typeof user.PASSWORD_HASH === "string" &&
      (await bcrypt.compare(currentPassword, user.PASSWORD_HASH));

    if (!isValid) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: "Current password is incorrect." }),
      );
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const updateResult = await connection.execute(
      `UPDATE USERS
       SET PASSWORD_HASH = :passwordHash
       WHERE USER_ID = :userId AND ACCOUNT_STATUS = 'ACTIVE'`,
      { passwordHash, userId },
      { autoCommit: true },
    );

    if (!updateResult.rowsAffected) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "User not found." }));
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ message: "Password updated successfully." }),
    );
  } catch (err) {
    console.error("Change Password Error:", err.code || err.name || err.message);
    markDatabaseError(res, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Failed to change password." }));
  } finally {
    if (connection) {
      await connection.close().catch(console.error);
    }
  }
}
