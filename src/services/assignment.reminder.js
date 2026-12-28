import { audienceFilter } from "../utils/groupRoles.js";
import { getConnection } from "../config/database.js";
import { createAndSendNotification } from "./notification.service.js";
import { getWorkTerm } from "../utils/groupTerminology.js";

async function execute(sql, binds = {}, options = {}) {
  const connection = await getConnection();
  try {
    return await connection.execute(sql, binds, options);
  } finally {
    await connection.close();
  }
}

// starts assignment reminder scheduler
export const startAssignmentReminderScheduler = (io, userSockets) => {
  let running = false;
  return setInterval(
    async () => {
      if (running) return;
      running = true;
      try {
        // date subtraction returns numeric days for the reminder windows
        const activeAssignments = await execute(
          `SELECT a.ASSIGNMENT_ID, a.TITLE, a.CHAT_ID,
                (CAST(a.DUE_DATE AS DATE) - CAST(CURRENT_TIMESTAMP AS DATE)) * 24 AS HOURS_LEFT,
                gm.GROUP_TYPE
         FROM ASSIGNMENT a
         LEFT JOIN GROUP_METADATA gm ON gm.CHAT_ID = a.CHAT_ID
         WHERE a.IS_LOCKED = 'N'
           AND a.DUE_DATE > CURRENT_TIMESTAMP
           AND a.DUE_DATE <= CURRENT_TIMESTAMP + INTERVAL '2' DAY`,
        );

        for (const row of activeAssignments.rows || []) {
          const assignmentId = row.ASSIGNMENT_ID ?? row[0];
          const title = row.TITLE ?? row[1];
          const chatId = row.CHAT_ID ?? row[2];
          const hoursLeft = row.HOURS_LEFT ?? row[3];
          const groupType = row.GROUP_TYPE ?? row[4];
          const term = getWorkTerm(groupType);

          // Trigger windows: 2 days, 1 day, and 1 hour (6-hour reminder removed)
          let intervalKey = null;
          let timeLabel = "";

          if (hoursLeft > 47 && hoursLeft <= 48.1) {
            intervalKey = "2d";
            timeLabel = "2 days";
          } else if (hoursLeft > 23 && hoursLeft <= 24.1) {
            intervalKey = "1d";
            timeLabel = "1 day";
          } else if (hoursLeft > 0.8 && hoursLeft <= 1.1) {
            intervalKey = "1h";
            timeLabel = "1 hour";
          }

          if (!intervalKey) continue;

          // select pending members and exclude reminders already recorded
          const pendingMembers = await execute(
            `SELECT cm.USER_ID FROM CHAT_MEMBER cm
           WHERE cm.CHAT_ID = :chatId AND cm.LEFT_AT IS NULL
             AND ${audienceFilter("ASSIGNMENT", ":assignmentId", "cm.USER_ID")}
             AND NOT EXISTS (
               SELECT 1 FROM ASSIGNMENT_SUBMISSION s
               WHERE s.ASSIGNMENT_ID = :assignmentId AND s.USER_ID = cm.USER_ID
             )
             AND NOT EXISTS (
               SELECT 1 FROM ASSIGNMENT_REMINDERS_LOG r
               WHERE r.ASSIGNMENT_ID = :assignmentId AND r.USER_ID = cm.USER_ID AND r.INTERVAL_KEY = :intervalKey
             )`,
            { chatId, assignmentId, intervalKey },
          );
          for (const member of pendingMembers.rows || []) {
            const userId = member.USER_ID ?? member[0];
            await createAndSendNotification(io, userSockets, {
              userId,
              type: "ASSIGNMENT_REMINDER",
              title: `${term.singular} Due Reminder`,
              body: `"${title}" is due in ${timeLabel}. Tap to open.`,
              chatId,
              assignmentId,
            });

            await execute(
              `INSERT INTO ASSIGNMENT_REMINDERS_LOG (ASSIGNMENT_ID, USER_ID, INTERVAL_KEY)
             VALUES (:assignmentId, :userId, :intervalKey)`,
              { assignmentId, userId, intervalKey },
              { autoCommit: true },
            );
          }
        }
      } catch (err) {
        console.error("Error running reminder scheduler:", err);
      } finally {
        running = false;
      }
    },
    5 * 60 * 1000,
  );
};
