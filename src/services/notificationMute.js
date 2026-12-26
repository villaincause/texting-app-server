export function validMuteDuration(minutes) {
  return [0, 15, 16, 1440].includes(minutes);
}

// gets notification mute
export async function getNotificationMute(connection, userId) {
  const { rows } = await connection.execute(
    `SELECT NOTIFICATIONS_MUTED_UNTIL AS "mutedUntil" FROM USERS
     WHERE USER_ID = :userId AND NOTIFICATIONS_MUTED_UNTIL > SYSTIMESTAMP`,
    { userId },
  );
  return rows[0]?.mutedUntil ?? null;
}

// checks whether account is muted
export async function isAccountMuted(connection, userId) {
  return Boolean(await getNotificationMute(connection, userId));
}

// sets notification mute
export function setNotificationMute(connection, userId, minutes) {
  return connection.execute(
    `UPDATE USERS SET NOTIFICATIONS_MUTED_UNTIL =
       CASE WHEN :minutes = 0 THEN NULL
            ELSE SYSTIMESTAMP + NUMTODSINTERVAL(:minutes, 'MINUTE') END
     WHERE USER_ID = :userId`,
    { minutes, userId },
  );
}
