import { markDatabaseError } from "../utils/database-error.js";
import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { phoneChangeOtp } from "../services/phoneChangeOtp.js";

// sends json
function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  return res.end(JSON.stringify(body));
}

// handles phone change verification and updates
export async function handlePhoneChange(req, res, verify) {
  const { userId } = req.user;
  const { phoneNumber, otp } = req.body || {};
  if (
    typeof phoneNumber !== "string" ||
    !/^\+8801[3-9]\d{8}$/.test(phoneNumber)
  ) {
    return sendJson(res, 400, {
      error: "Enter a valid Bangladeshi mobile number.",
    });
  }
  if (verify && (typeof otp !== "string" || !/^\d{6}$/.test(otp))) {
    return sendJson(res, 400, { error: "Enter the six-digit code." });
  }

  let connection;
  try {
    connection = await getConnection();
    if (verify) {
      const currentPhone = phoneChangeOtp.consume(userId, phoneNumber, otp);
      if (!currentPhone) {
        return sendJson(res, 400, {
          error: "Invalid or expired code. Request a new code if needed.",
        });
      }
      // keep the existing user id and require the number seen when the code was sent
      const result = await connection.execute(
        `UPDATE USERS SET PHONE_NUMBER = :phoneNumber
         WHERE USER_ID = :userId AND PHONE_NUMBER = :currentPhone AND ACCOUNT_STATUS = 'ACTIVE'`,
        { userId, phoneNumber, currentPhone },
        { autoCommit: false },
      );
      if (!result.rowsAffected) {
        return sendJson(res, 409, {
          error: "Your account has changed. Request a new code.",
        });
      }
      await connection.execute(
        "UPDATE CONTACTS SET MATCHED_PHONE_NUMBER = NULL WHERE CONTACT_USER_ID = :userId AND MATCHED_PHONE_NUMBER = :currentPhone",
        { userId, currentPhone },
        { autoCommit: false },
      );
      await connection.commit();
      return sendJson(res, 200, { phoneNumber });
    }

    const result = await connection.execute(
      `SELECT u.PHONE_NUMBER,
              (SELECT COUNT(*) FROM USERS WHERE PHONE_NUMBER = :phoneNumber) AS NUMBER_IN_USE
       FROM USERS u WHERE u.USER_ID = :userId AND u.ACCOUNT_STATUS = 'ACTIVE'`,
      { userId, phoneNumber },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const account = result.rows[0];
    if (!account)
      return sendJson(res, 403, { error: "Your account is unavailable." });
    if (account.PHONE_NUMBER === phoneNumber) {
      return sendJson(res, 400, { error: "Enter a different phone number." });
    }
    if (account.NUMBER_IN_USE) {
      return sendJson(res, 409, { error: "This number is already in use." });
    }

    await connection.close();
    connection = null;
    if (
      !(await phoneChangeOtp.send(userId, account.PHONE_NUMBER, phoneNumber))
    ) {
      return sendJson(res, 429, {
        error: "Wait a minute before requesting another code.",
      });
    }
    return sendJson(res, 200, { message: "Verification code sent." });
  } catch (error) {
    if (error.errorNum === 1) {
      return sendJson(res, 409, { error: "This number is already in use." });
    }
    console.error("Phone change failed:", error.code || error.name);
    markDatabaseError(res, error);
    return sendJson(res, verify ? 500 : 503, {
      error: verify
        ? "Unable to change your phone number."
        : "Unable to send the code. Try again in a minute.",
    });
  } finally {
    // closing an uncommitted Oracle connection rolls back any partial change
    await connection
      ?.close()
      .catch((error) => console.error("Connection close error:", error));
  }
}
