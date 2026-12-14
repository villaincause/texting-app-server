import oracledb from "oracledb";
import { getConnection } from "../config/database.js";

// Generate canonical phone variants so local (01XXXXXXXXX) and E.164 (+8801XXXXXXXXX) match
function getPhoneVariants(phone) {
  if (!phone) return [];

  let cleaned = String(phone)
    .trim()
    .replace(/[^\d+]/g, "");

  if (!cleaned) return [];

  // Convert 00XXXXXXXX -> +XXXXXXXX
  cleaned = cleaned.replace(/^00/, "+");

  const variants = new Set([cleaned]);
  const digitsOnly = cleaned.replace(/\D/g, "");

  if (digitsOnly) {
    variants.add(digitsOnly);
    variants.add(`+${digitsOnly}`);
  }

  // Bangladesh local (01XXXXXXXXX) <-> international (+8801XXXXXXXXX / 8801XXXXXXXXX)
  if (/^01\d{9}$/.test(digitsOnly)) {
    variants.add(`+88${digitsOnly}`);
    variants.add(`88${digitsOnly}`);
  } else if (/^8801\d{9}$/.test(digitsOnly)) {
    variants.add(`+${digitsOnly}`);
    variants.add(`0${digitsOnly.slice(3)}`);
  }

  return Array.from(variants);
}

// Get user's contacts list
export async function handleGetContacts(req, res) {
  const userId = req.user?.userId;

  let connection;

  try {
    connection = await getConnection();

    const sql = `
      SELECT 
        c.CONTACT_ID,
        c.SAVED_NAME,
        u.USER_ID AS CONTACT_USER_ID,
        u.USERNAME,
        u.FULL_NAME,
        u.PHONE_NUMBER,
        u.PROFILE_PICTURE,
        u.BIO,
        u.IS_ONLINE,
        u.LAST_SEEN
      FROM CONTACTS c
      JOIN USERS u 
        ON c.CONTACT_USER_ID = u.USER_ID
      WHERE c.USER_ID = :userId
      ORDER BY NVL(c.SAVED_NAME, NVL(u.FULL_NAME, u.USERNAME)) ASC
    `;

    const result = await connection.execute(
      sql,
      { userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    if (!res.headersSent) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          contacts: result.rows || [],
        }),
      );
    }
  } catch (err) {
    console.error("Get Contacts Error:", err);

    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "Failed to fetch contacts",
        }),
      );
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {}
    }
  }
}

// Sync phone contacts from mobile device
export async function handleSyncContacts(req, res) {
  const userId = req.user?.userId;
  const { phoneNumbers } = req.body || {};

  if (!Array.isArray(phoneNumbers) || phoneNumbers.length === 0) {
    if (!res.headersSent) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "No phone numbers provided",
        }),
      );
    }

    return;
  }

  let connection;

  try {
    connection = await getConnection();

    // Map each phone variant to the user's saved contact name
    const variantToName = new Map();
    for (const item of phoneNumbers) {
      if (!item?.phoneNumber) continue;
      const savedName = item.savedName ? String(item.savedName).trim() : null;
      const variants = getPhoneVariants(item.phoneNumber);

      for (const variant of variants) {
        if (!variantToName.has(variant) || (savedName && savedName !== "Unknown")) {
          variantToName.set(variant, savedName);
        }
      }
    }

    if (variantToName.size === 0) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ message: "Sync complete", syncedCount: 0 }));
    }

    // Fetch all other registered users and match in memory using canonical phone variants
    const usersResult = await connection.execute(
      `SELECT USER_ID, PHONE_NUMBER FROM USERS WHERE USER_ID != :userId AND PHONE_NUMBER IS NOT NULL`,
      { userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const matchedUsers = new Map(); // CONTACT_USER_ID -> savedName
    for (const row of usersResult.rows || []) {
      const dbVariants = getPhoneVariants(row.PHONE_NUMBER);
      for (const v of dbVariants) {
        if (variantToName.has(v)) {
          const candidateName = variantToName.get(v);
          const existingName = matchedUsers.get(row.USER_ID);
          if (!existingName || (candidateName && candidateName !== "Unknown")) {
            matchedUsers.set(row.USER_ID, candidateName);
          }
          break;
        }
      }
    }

    const insertSql = `
      INSERT INTO CONTACTS (
        USER_ID,
        CONTACT_USER_ID,
        SAVED_NAME
      )
      SELECT
        :userId,
        :contactUserId,
        :savedName
      FROM DUAL
      WHERE NOT EXISTS (
        SELECT 1
        FROM CONTACTS
        WHERE USER_ID = :userId
          AND CONTACT_USER_ID = :contactUserId
      )
    `;

    const updateNameSql = `
      UPDATE CONTACTS
      SET SAVED_NAME = :savedName
      WHERE USER_ID = :userId
        AND CONTACT_USER_ID = :contactUserId
        AND :savedName IS NOT NULL
        AND :savedName != 'Unknown'
        AND NVL(SAVED_NAME, '') != :savedName
    `;

    let syncedCount = 0;

    for (const [contactUserId, savedName] of matchedUsers.entries()) {
      const insertRes = await connection.execute(
        insertSql,
        {
          userId,
          contactUserId,
          savedName: savedName || null,
        },
        { autoCommit: false },
      );

      if (insertRes.rowsAffected > 0) {
        syncedCount += insertRes.rowsAffected;
      } else if (savedName) {
        await connection.execute(
          updateNameSql,
          {
            userId,
            contactUserId,
            savedName,
          },
          { autoCommit: false },
        );
      }
    }

    await connection.commit();

    if (!res.headersSent) {
      res.writeHead(200, { "Content-Type": "application/json" });

      return res.end(
        JSON.stringify({
          message: "Sync complete",
          syncedCount,
        }),
      );
    }
  } catch (err) {
    console.error("Sync Error:", err);

    if (connection) {
      try {
        await connection.rollback();
      } catch (rErr) {}
    }

    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });

      return res.end(
        JSON.stringify({
          error: "Failed to sync contacts",
          details: err.message,
        }),
      );
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {}
    }
  }
}