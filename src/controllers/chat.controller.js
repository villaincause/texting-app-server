import { audienceFilter, checkSoleAdminGuard } from "../utils/groupRoles.js";
import { markDatabaseError } from "../utils/database-error.js";
import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { visiblePhoneSql } from "../utils/phonePrivacy.js";
import {
  getIO,
  isUserOnline,
  notifyChatListChanged,
} from "../socket/socket.js";
import { decryptText } from "../utils/encryption.js";
import {
  decodeChatMessageText,
  encodeWallpaperNotice,
  formatWallpaperNotice,
  getNoticeMessageType,
  normalizeWallpaper,
  readStoredWallpaper,
  WALLPAPER_CHANGE_TYPE,
} from "../utils/wallpaperActivity.js";
import {
  emitGroupActivity,
  formatMemberList,
  getUserDisplayName,
  insertGroupActivity,
} from "../utils/systemActivity.js";

// Access or initiate a 1-on-1 DIRECT chat with a contact
export async function handleCreateOrGetDirectChat(req, res) {
  const userId = req.user?.userId || req.userId;
  const { recipientId } = req.body || {};

  if (!recipientId) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "recipientId is required" }));
    }
    return;
  }

  if (Number(userId) === Number(recipientId)) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({ error: "Cannot create a direct chat with yourself" }),
      );
    }
    return;
  }

  let connection;
  try {
    connection = await getConnection();

    const findExistingSql = `
      SELECT cm1.CHAT_ID
      FROM CHAT_MEMBER cm1
      JOIN CHAT_MEMBER cm2 ON cm1.CHAT_ID = cm2.CHAT_ID
      JOIN CHAT c ON cm1.CHAT_ID = c.CHAT_ID
      WHERE cm1.USER_ID = :userId
        AND cm2.USER_ID = :recipientId
        AND c.CHAT_TYPE = 'DIRECT'
    `;

    const existingResult = await connection.execute(
      findExistingSql,
      { userId, recipientId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const blockRes = await connection.execute(
      `SELECT
         CASE WHEN EXISTS (
           SELECT 1 FROM BLOCKED_USER
           WHERE USER_ID = :userId AND BLOCKED_USER_ID = :recipientId
         ) THEN 1 ELSE 0 END AS BLOCKED_BY_ME,
         CASE WHEN EXISTS (
           SELECT 1 FROM BLOCKED_USER
           WHERE USER_ID = :recipientId AND BLOCKED_USER_ID = :userId
         ) THEN 1 ELSE 0 END AS BLOCKED_BY_OTHER
       FROM DUAL`,
      { userId, recipientId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const blockedByMe = Boolean(blockRes.rows?.[0]?.BLOCKED_BY_ME);
    const blockedByOther = Boolean(blockRes.rows?.[0]?.BLOCKED_BY_OTHER);

    // allow reopening an existing chat so the user can view history or unblock
    if (existingResult.rows.length > 0) {
      const chatId = existingResult.rows[0].CHAT_ID;
      if (!res.headersSent) {
        res.writeHead(200);
        return res.end(
          JSON.stringify({
            chatId,
            isNew: false,
            blockedByMe,
            blockedByOther,
            isBlocked: blockedByMe || blockedByOther,
          }),
        );
      }
      return;
    }

    if (blockedByMe || blockedByOther) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({
            error: blockedByMe
              ? "You blocked this contact. Unblock them to start a chat."
              : "Cannot start a chat with this user.",
          }),
        );
      }
      return;
    }

    const createChatSql = `
      INSERT INTO CHAT (CHAT_TYPE)
      VALUES ('DIRECT')
      RETURNING CHAT_ID INTO :chatId
    `;

    const chatBindVars = {
      chatId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
    };

    const chatResult = await connection.execute(createChatSql, chatBindVars);
    const newChatId = chatResult.outBinds.chatId[0];

    const addMemberSql = `
      INSERT INTO CHAT_MEMBER (CHAT_ID, USER_ID, ROLE)
      VALUES (:chatId, :memberUserId, 'MEMBER')
    `;

    await connection.execute(addMemberSql, {
      chatId: newChatId,
      memberUserId: userId,
    });
    await connection.execute(addMemberSql, {
      chatId: newChatId,
      memberUserId: recipientId,
    });

    await connection.commit();

    if (!res.headersSent) {
      res.writeHead(201);
      return res.end(JSON.stringify({ chatId: newChatId, isNew: true }));
    }
  } catch (err) {
    console.error("Create Chat Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch {}
    }
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(
        JSON.stringify({ error: "Failed to create or retrieve chat session" }),
      );
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// Get active chats for the logged-in user (20 per page + search + GROUP_METADATA + WALLPAPER)
export async function handleGetUserChats(req, res) {
  const userId = req.user?.userId || req.userId;
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const limit = Math.min(
    Math.max(parseInt(parsedUrl.searchParams.get("limit"), 10) || 20, 1),
    50,
  );
  const offset = Math.max(
    parseInt(parsedUrl.searchParams.get("offset"), 10) || 0,
    0,
  );
  const search = (parsedUrl.searchParams.get("search") || "")
    .trim()
    .toLowerCase();
  const requestedId = parsedUrl.searchParams.get("chatId");
  const category = parsedUrl.searchParams.get("category") || "all";
  const chatId = Number(requestedId);
  if (requestedId !== null && (!Number.isSafeInteger(chatId) || chatId <= 0)) {
    res.writeHead(400);
    return res.end(JSON.stringify({ error: "Invalid chat ID" }));
  }

  let connection;
  try {
    connection = await getConnection();

    const eligibleSql = `
      SELECT 
        c.CHAT_ID,
        c.CHAT_TYPE,
        c.TITLE,
        cm.ROLE AS MY_ROLE,
        cm.LAST_REACTION_SEEN_AT,
        c.WALLPAPER,
        c.CREATED_AT,
        CASE WHEN c.CHAT_TYPE = 'GROUP' THEN (
          SELECT COUNT(*) FROM CHAT_MEMBER counted_member
          WHERE counted_member.CHAT_ID = c.CHAT_ID AND counted_member.LEFT_AT IS NULL
        ) END AS MEMBER_COUNT,
        gm.GROUP_TYPE,
        gm.DESCRIPTION AS GROUP_DESCRIPTION,
        gm.PROFILE_PICTURE AS GROUP_PROFILE_PICTURE,
        gm.RESTRICT_MESSAGING,
        lm.MESSAGE_ID AS LAST_MESSAGE_ID,
        lm.MESSAGE_TEXT AS LAST_MESSAGE_TEXT,
        lm.MESSAGE_TYPE AS LAST_MESSAGE_TYPE,
        lm.SENT_AT AS LAST_MESSAGE_SENT_AT,
        lm.SENDER_ID AS LAST_MESSAGE_SENDER_ID,
        CASE WHEN EXISTS (
          SELECT 1 FROM MESSAGE_STATUS ms
          WHERE ms.MESSAGE_ID = lm.MESSAGE_ID
            AND ms.USER_ID <> lm.SENDER_ID AND ms.STATUS = 'SEEN'
        ) THEN 1 ELSE 0 END AS LAST_MESSAGE_SEEN,
        (SELECT COUNT(*) FROM MESSAGE unread
         WHERE unread.CHAT_ID = c.CHAT_ID AND unread.SENDER_ID <> :userId
           AND ${audienceFilter("MESSAGE", "unread.MESSAGE_ID")}
           AND unread.SENT_AT >= cm.JOINED_AT
           AND NVL(unread.DELETED_FOR_ALL, 'N') <> 'Y'
           AND NOT EXISTS (
             SELECT 1 FROM MESSAGE_STATUS ms
             WHERE ms.MESSAGE_ID = unread.MESSAGE_ID AND ms.USER_ID = :userId
               AND ms.STATUS = 'SEEN'
           )
           AND NOT EXISTS (
             SELECT 1 FROM MESSAGE_DELETE md
             WHERE md.MESSAGE_ID = unread.MESSAGE_ID AND md.USER_ID = :userId
           )
        ) AS UNREAD_COUNT,
        u.USER_ID AS OTHER_USER_ID,
        u.USERNAME AS OTHER_USERNAME,
        u.FULL_NAME AS OTHER_FULL_NAME,
        u.PROFILE_PICTURE AS OTHER_PROFILE_PICTURE,
        u.IS_ONLINE AS OTHER_IS_ONLINE,
        u.LAST_SEEN AS OTHER_LAST_SEEN,
        CASE WHEN c.CHAT_TYPE = 'DIRECT' AND EXISTS (
          SELECT 1 FROM BLOCKED_USER b
          WHERE b.USER_ID = :userId AND b.BLOCKED_USER_ID = u.USER_ID
        ) THEN 1 ELSE 0 END AS BLOCKED_BY_ME,
        CASE WHEN c.CHAT_TYPE = 'DIRECT' AND EXISTS (
          SELECT 1 FROM BLOCKED_USER b
          WHERE b.USER_ID = u.USER_ID AND b.BLOCKED_USER_ID = :userId
        ) THEN 1 ELSE 0 END AS BLOCKED_BY_OTHER,
        saved.SAVED_NAME AS SAVED_CONTACT_NAME,
        lr.REACTION AS LAST_REACTION_EMOJI,
        lr.CREATED_AT AS LAST_REACTION_AT,
        lr.REACTION_USER_ID,
        lr.REACTION_MESSAGE_ID,
        lr.REACTION_USER_NAME,
        lr.REACTION_USERNAME,
        lr.REACTION_MESSAGE_TEXT,
        lr.REACTION_MESSAGE_TYPE
      FROM CHAT c
      JOIN CHAT_MEMBER cm ON c.CHAT_ID = cm.CHAT_ID
      LEFT JOIN GROUP_METADATA gm ON c.CHAT_ID = gm.CHAT_ID
      OUTER APPLY (
        SELECT m.MESSAGE_ID, m.MESSAGE_TEXT, m.MESSAGE_TYPE, m.SENT_AT, m.SENDER_ID
        FROM MESSAGE m
        WHERE m.CHAT_ID = c.CHAT_ID AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID")} AND NOT EXISTS (
          SELECT 1 FROM MESSAGE_DELETE md
          WHERE md.MESSAGE_ID = m.MESSAGE_ID AND md.USER_ID = :userId
        )
        ORDER BY m.SENT_AT DESC, m.MESSAGE_ID DESC
        FETCH FIRST 1 ROW ONLY
      ) lm
      OUTER APPLY (
        SELECT r.REACTION, r.CREATED_AT, r.USER_ID AS REACTION_USER_ID,
               r.MESSAGE_ID AS REACTION_MESSAGE_ID,
               ru.FULL_NAME AS REACTION_USER_NAME,
               ru.USERNAME AS REACTION_USERNAME,
               rm.MESSAGE_TEXT AS REACTION_MESSAGE_TEXT,
               rm.MESSAGE_TYPE AS REACTION_MESSAGE_TYPE
        FROM MESSAGE_REACTION r
        JOIN USERS ru ON ru.USER_ID = r.USER_ID
        JOIN MESSAGE rm ON rm.MESSAGE_ID = r.MESSAGE_ID
        WHERE rm.CHAT_ID = c.CHAT_ID
          AND r.USER_ID <> :userId
          AND ${audienceFilter("MESSAGE", "r.MESSAGE_ID")}
          AND NOT EXISTS (
            SELECT 1 FROM MESSAGE_DELETE md
            WHERE md.MESSAGE_ID = r.MESSAGE_ID AND md.USER_ID = :userId
          )
        ORDER BY r.CREATED_AT DESC, r.REACTION_ID DESC
        FETCH FIRST 1 ROW ONLY
      ) lr
      OUTER APPLY (
        SELECT peer.USER_ID FROM CHAT_MEMBER peer
        WHERE peer.CHAT_ID = c.CHAT_ID AND peer.USER_ID <> :userId AND c.CHAT_TYPE = 'DIRECT'
        ORDER BY peer.USER_ID
        FETCH FIRST 1 ROW ONLY
      ) cm2
      LEFT JOIN USERS u ON cm2.USER_ID = u.USER_ID
      LEFT JOIN CONTACTS saved ON saved.USER_ID = :userId AND saved.CONTACT_USER_ID = u.USER_ID
      WHERE cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
        ${requestedId === null ? "" : "AND c.CHAT_ID = :chatId"}
        ${category === "groups" ? "AND c.CHAT_TYPE = 'GROUP'" : ""}
    `;
    const order =
      "NVL(LAST_MESSAGE_SENT_AT, CREATED_AT) DESC, LAST_MESSAGE_ID DESC NULLS LAST, CHAT_ID DESC";
    const unreadReactionFilter = `LAST_REACTION_EMOJI IS NOT NULL
      AND LAST_REACTION_AT > LAST_MESSAGE_SENT_AT
      AND (LAST_REACTION_SEEN_AT IS NULL OR LAST_REACTION_AT > LAST_REACTION_SEEN_AT)`;
    const filtered = `SELECT * FROM eligible ${category === "unread" ? `WHERE UNREAD_COUNT > 0 OR (${unreadReactionFilter})` : ""}`;
    // encrypted previews still need application-side matching
    const sql = `WITH eligible AS (${eligibleSql}), filtered AS (${filtered})
      ${
        search
          ? `SELECT * FROM filtered ORDER BY ${order}`
          : `SELECT totals.TOTAL_CHAT_COUNT, page.*
           FROM (SELECT COUNT(*) AS TOTAL_CHAT_COUNT FROM filtered) totals
           LEFT JOIN (
             SELECT * FROM filtered ORDER BY ${order}
             OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY
           ) page ON 1 = 1
           ORDER BY ${order}`
      }`;

    const result = await connection.execute(
      sql,
      {
        userId,
        ...(requestedId === null ? {} : { chatId }),
        ...(search ? {} : { offset, limit }),
      },
      {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        fetchInfo: { LAST_MESSAGE_TEXT: { type: oracledb.STRING } },
      },
    );

    const pagedChats = [];
    let total = search ? 0 : Number(result.rows?.[0]?.TOTAL_CHAT_COUNT ?? 0);

    for (const {
      TOTAL_CHAT_COUNT,
      SAVED_CONTACT_NAME,
      ...row
    } of result.rows || []) {
      if (row.CHAT_ID == null) continue;
      const isGroup = row.CHAT_TYPE === "GROUP";
      const savedContactName = SAVED_CONTACT_NAME;

      const resolvedName = isGroup
        ? row.TITLE || "Group Chat"
        : savedContactName ||
          row.OTHER_FULL_NAME ||
          row.OTHER_USERNAME ||
          row.TITLE ||
          "Unknown User";

      const decryptedLastMessage = row.LAST_MESSAGE_TEXT
        ? decodeChatMessageText(row.LAST_MESSAGE_TEXT)
        : "";

      if (search) {
        const haystacks = [
          resolvedName,
          row.OTHER_USERNAME,
          row.OTHER_FULL_NAME,
          decryptedLastMessage,
        ]
          .filter(Boolean)
          .map((v) => String(v).toLowerCase());

        if (!haystacks.some((h) => h.includes(search))) continue;
        const matchedIndex = total++;
        if (matchedIndex < offset || pagedChats.length === limit) continue;
      }

      const reactionText = row.REACTION_MESSAGE_TEXT
        ? decodeChatMessageText(row.REACTION_MESSAGE_TEXT)
        : "";
      const reactionType = String(row.REACTION_MESSAGE_TYPE || "").toUpperCase();
      const reactionSnippet = String(reactionText || "").trim();
      const reactionLabel =
        reactionSnippet ||
        (reactionType === "IMAGE"
          ? "Photo"
          : reactionType === "VIDEO"
            ? "Video"
            : reactionType === "AUDIO"
              ? "Voice message"
              : reactionType === "DOCUMENT"
                ? "Document"
                : "Message");
      const reactionUserName =
        row.REACTION_USER_NAME || row.REACTION_USERNAME || "Someone";
      const lastReactionTime = row.LAST_REACTION_AT
        ? new Date(row.LAST_REACTION_AT).getTime()
        : 0;
      const lastMessageTimeForReaction = row.LAST_MESSAGE_SENT_AT
        ? new Date(row.LAST_MESSAGE_SENT_AT).getTime()
        : 0;
      const lastReactionSeenTime = row.LAST_REACTION_SEEN_AT
        ? new Date(row.LAST_REACTION_SEEN_AT).getTime()
        : 0;
      const hasNewerReaction =
        Boolean(row.LAST_REACTION_EMOJI) &&
        lastReactionTime > lastMessageTimeForReaction;
      const hasUnreadReaction =
        hasNewerReaction && lastReactionTime > lastReactionSeenTime;
      const lastReaction = row.LAST_REACTION_EMOJI
        ? {
            emoji: row.LAST_REACTION_EMOJI,
            userId: row.REACTION_USER_ID ?? null,
            userName: reactionUserName,
            messageId: row.REACTION_MESSAGE_ID ?? null,
            preview:
              reactionUserName +
              " reacted " +
              row.LAST_REACTION_EMOJI +
              ' to: "' +
              reactionLabel +
              '"',
            createdAt: row.LAST_REACTION_AT || null,
          }
        : null;
      const lastReactionPreview = lastReaction ? lastReaction.preview : null;

      const isOtherOnline =
        row.OTHER_IS_ONLINE === "Y" ||
        row.OTHER_IS_ONLINE === 1 ||
        row.OTHER_IS_ONLINE === true;
      const blockedByMe = !isGroup && Boolean(row.BLOCKED_BY_ME);
      const blockedByOther = !isGroup && Boolean(row.BLOCKED_BY_OTHER);
      const isBlocked = blockedByMe || blockedByOther;

      pagedChats.push({
        ...row,
        BLOCKED_BY_ME: blockedByMe,
        BLOCKED_BY_OTHER: blockedByOther,
        IS_BLOCKED: isBlocked,
        blockedByMe,
        blockedByOther,
        isBlocked,
        LAST_MESSAGE_TEXT: decryptedLastMessage || null,
        CHAT_NAME: resolvedName,
        chatId: row.CHAT_ID,
        chatType: row.CHAT_TYPE,
        groupType: isGroup ? row.GROUP_TYPE || "WORK" : null,
        RESTRICT_MESSAGING: isGroup
          ? row.RESTRICT_MESSAGING === "Y"
            ? "Y"
            : "N"
          : "N",
        restrictMessaging: isGroup && row.RESTRICT_MESSAGING === "Y",
        isGroup,
        name: resolvedName,
        title: resolvedName,
        chatName: resolvedName,
        DISPLAY_NAME: resolvedName,
        wallpaper: row.WALLPAPER || null,
        lastMessage: decryptedLastMessage,
        lastMessageTime: row.LAST_MESSAGE_SENT_AT || row.CREATED_AT,
        lastReaction,
        hasNewerReaction,
        HAS_NEWER_REACTION: hasNewerReaction ? 1 : 0,
        hasUnreadReaction,
        HAS_UNREAD_REACTION: hasUnreadReaction ? 1 : 0,
        LAST_REACTION_EMOJI: row.LAST_REACTION_EMOJI || null,
        LAST_REACTION_AT: row.LAST_REACTION_AT || null,
        LAST_REACTION_USER_ID: row.REACTION_USER_ID ?? null,
        LAST_REACTION_USER_NAME:
          row.REACTION_USER_NAME || row.REACTION_USERNAME || null,
        LAST_REACTION_MESSAGE_ID: row.REACTION_MESSAGE_ID ?? null,
        LAST_REACTION_PREVIEW: lastReactionPreview,
        otherUser: !isGroup
          ? {
              userId: row.OTHER_USER_ID,
              username: row.OTHER_USERNAME,
              fullName: row.OTHER_FULL_NAME,
              profilePicture: row.OTHER_PROFILE_PICTURE || null,
              isOnline: isOtherOnline,
              lastSeen: row.OTHER_LAST_SEEN,
            }
          : null,
      });
    }

    const hasMore = offset + limit < total;

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          chats: pagedChats,
          limit,
          offset,
          hasMore,
          total,
        }),
      );
    }
  } catch (err) {
    console.error(
      "Fetch Chats Error:",
      err?.errorNum || "",
      err?.message || err,
    );
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to fetch user chats" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// Get Group Members for a specified Chat ID
export async function handleGetGroupMembers(req, res, chatId) {
  if (!chatId) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "chatId is required" }));
    }
    return;
  }

  let connection;
  try {
    connection = await getConnection();

    const sql = `
      SELECT 
        u.USER_ID,
        u.USERNAME,
        u.FULL_NAME,
        ${visiblePhoneSql("u", "viewerId")} AS PHONE_NUMBER,
        u.PROFILE_PICTURE,
        cm.ROLE,
        cm.ADMIN_TITLE,
        cm.JOINED_AT
      FROM CHAT_MEMBER cm
      JOIN USERS u ON cm.USER_ID = u.USER_ID
      WHERE cm.CHAT_ID = :chatId AND cm.LEFT_AT IS NULL
        AND EXISTS (
          SELECT 1 FROM CHAT_MEMBER viewer
          WHERE viewer.CHAT_ID = cm.CHAT_ID AND viewer.USER_ID = :viewerId
            AND viewer.LEFT_AT IS NULL
        )
      ORDER BY CASE WHEN cm.ROLE = 'ADMIN' THEN 1 ELSE 2 END, u.FULL_NAME ASC
    `;

    const result = await connection.execute(
      sql,
      { chatId, viewerId: req.user.userId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const members = result.rows.map((m) => ({
      userId: m.USER_ID,
      username: m.USERNAME,
      fullName: m.FULL_NAME,
      phoneNumber: m.PHONE_NUMBER,
      profilePicture: m.PROFILE_PICTURE || null,
      isOnline: isUserOnline(m.USER_ID),
      role: m.ROLE,
      adminTitle: m.ADMIN_TITLE || null,
      joinedAt: m.JOINED_AT,
    }));

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(JSON.stringify({ members }));
    }
  } catch (err) {
    console.error("Get Group Members Error:", err);
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(
        JSON.stringify({ error: "Failed to fetch group members" }),
      );
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// Add Member(s) to a Group Chat (Restricted to requester's saved CONTACTS)
export async function handleAddGroupMember(req, res, chatId) {
  const currentUserId = req.user?.userId || req.userId;
  const { targetUserId, memberIds } = req.body || {};

  const rawTargetIds =
    memberIds && Array.isArray(memberIds)
      ? memberIds
      : targetUserId
        ? [targetUserId]
        : [];

  const targetIds = [
    ...new Set(
      rawTargetIds
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id !== Number(currentUserId)),
    ),
  ];

  if (!chatId || targetIds.length === 0) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({
          error: "chatId and targetUserId (or memberIds) are required",
        }),
      );
    }
    return;
  }

  let connection;
  try {
    connection = await getConnection();

    const checkAuthSql = `
      SELECT ROLE 
      FROM CHAT_MEMBER 
      WHERE CHAT_ID = :chatId AND USER_ID = :currentUserId
    `;
    const authResult = await connection.execute(
      checkAuthSql,
      { chatId: Number(chatId), currentUserId: Number(currentUserId) },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    if (!authResult.rows || authResult.rows.length === 0) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({ error: "Not authorized to modify this chat" }),
        );
      }
      return;
    }

    // Verify every target user is in the requester's saved CONTACTS
    const contactsResult = await connection.execute(
      `SELECT CONTACT_USER_ID FROM CONTACTS WHERE USER_ID = :currentUserId`,
      { currentUserId: Number(currentUserId) },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const allowedContactIds = new Set(
      (contactsResult.rows || []).map((r) => Number(r.CONTACT_USER_ID)),
    );

    const hasUnauthorizedTarget = targetIds.some(
      (uid) => !allowedContactIds.has(uid),
    );

    if (hasUnauthorizedTarget) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({
            error: "You can only add people from your saved contacts",
          }),
        );
      }
      return;
    }

    const insertSql = `
      INSERT INTO CHAT_MEMBER (CHAT_ID, USER_ID, ROLE, JOINED_AT)
      SELECT :chatId, :targetUserId, 'MEMBER', SYSDATE
      FROM DUAL
      WHERE EXISTS (
        SELECT 1
        FROM CONTACTS
        WHERE USER_ID = :currentUserId AND CONTACT_USER_ID = :targetUserId
      )
      AND NOT EXISTS (
        SELECT 1 
        FROM CHAT_MEMBER 
        WHERE CHAT_ID = :chatId AND USER_ID = :targetUserId
      )
    `;

    let totalInserted = 0;
    const addedIds = [];
    for (const uid of targetIds) {
      const result = await connection.execute(
        insertSql,
        {
          chatId: Number(chatId),
          currentUserId: Number(currentUserId),
          targetUserId: uid,
        },
        { autoCommit: false },
      );
      if (result.rowsAffected > 0) {
        totalInserted += result.rowsAffected;
        addedIds.push(uid);
      }
    }

    let activity = null;
    if (addedIds.length > 0) {
      const actorName = await getUserDisplayName(connection, currentUserId);
      const memberNames = [];
      for (const uid of addedIds) {
        memberNames.push(await getUserDisplayName(connection, uid));
      }
      activity = await insertGroupActivity(connection, {
        chatId: Number(chatId),
        senderId: Number(currentUserId),
        text: `${actorName} added ${formatMemberList(memberNames)}.`,
      });
    }

    await connection.commit();

    if (totalInserted === 0) {
      if (!res.headersSent) {
        res.writeHead(400);
        return res.end(
          JSON.stringify({
            error: "Selected user(s) are already members of this chat",
          }),
        );
      }
      return;
    }

    if (activity) {
      emitGroupActivity(Number(chatId), activity);
      await notifyChatListChanged(connection, Number(chatId));
    }

    if (!res.headersSent) {
      res.writeHead(201);
      return res.end(
        JSON.stringify({
          message: `${totalInserted} member(s) added successfully`,
        }),
      );
    }
  } catch (err) {
    console.error("Add Group Member Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch {}
    }
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(
        JSON.stringify({ error: "Failed to add member(s) to group" }),
      );
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// POST /api/chats/:chatId/leave or DELETE /api/chats/:chatId/members/me
// Removes the current user from the group while preventing the sole active ADMIN from exiting a multi-member group
export async function handleLeaveGroup(req, res, chatId) {
  const userId = req.user?.userId || req.userId;
  const numericChatId = Number(chatId);
  const numericUserId = Number(userId);

  if (!Number.isFinite(numericChatId) || !Number.isFinite(numericUserId)) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "Invalid chatId or userId" }));
    }
    return;
  }

  let connection;
  try {
    connection = await getConnection();

    // Verify chat exists and is a GROUP
    const chatRes = await connection.execute(
      `SELECT CHAT_TYPE FROM CHAT WHERE CHAT_ID = :chatId FOR UPDATE`,
      { chatId: numericChatId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: false },
    );

    if (!chatRes.rows || chatRes.rows.length === 0) {
      if (!res.headersSent) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "Group not found" }));
      }
      return;
    }

    if (chatRes.rows[0].CHAT_TYPE !== "GROUP") {
      if (!res.headersSent) {
        res.writeHead(400);
        return res.end(
          JSON.stringify({ error: "You can only exit group chats" }),
        );
      }
      return;
    }

    // Verify requester is currently active in CHAT_MEMBER
    const memberRes = await connection.execute(
      `SELECT ROLE FROM CHAT_MEMBER
       WHERE CHAT_ID = :chatId AND USER_ID = :userId AND LEFT_AT IS NULL`,
      { chatId: numericChatId, userId: numericUserId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: false },
    );

    if (!memberRes.rows || memberRes.rows.length === 0) {
      await connection.rollback();
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(
          JSON.stringify({ error: "You are not a member of this group" }),
        );
      }
      return;
    }

    const blocked = await checkSoleAdminGuard(
      connection,
      { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: false },
      numericChatId,
      numericUserId,
    );
    if (blocked) {
      await connection.rollback();
      if (!res.headersSent) {
        res.writeHead(blocked.status, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(blocked.data));
      }
      return;
    }

    // Remove the user from CHAT_MEMBER (role assignments cascade automatically)
    await connection.execute(
      `DELETE FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :userId`,
      { chatId: numericChatId, userId: numericUserId },
      { autoCommit: false },
    );

    await connection.commit();

    try {
      const io = getIO();
      io.to(`chat_${numericChatId}`).emit("group_member_left", {
        chatId: numericChatId,
        userId: numericUserId,
      });
    } catch {}

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          success: true,
          message: "Exited group successfully",
          chatId: numericChatId,
        }),
      );
    }
  } catch (err) {
    console.error("Leave Group Error:", err);
    if (connection) {
      try {
        await connection.rollback();
      } catch {}
    }
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(JSON.stringify({ error: "Failed to exit group" }));
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// GET /api/chats/:chatId/shared-resources
// Returns 10 recent media (images/videos), 15 recent links, and 10 recent documents in order
export async function handleGetChatSharedResources(req, res, chatId) {
  const userId = req.user?.userId || req.userId;

  let connection;
  try {
    connection = await getConnection();

    const memberRes = await connection.execute(
      `SELECT 1 FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :userId`,
      { chatId: Number(chatId), userId: Number(userId) },
    );

    if (memberRes.rows.length === 0) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(JSON.stringify({ error: "Access denied" }));
      }
      return;
    }

    const baseVisibilityFilter = `
      m.CHAT_ID = :chatId
      AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID")}
      AND m.DELETED_FOR_ALL = 'N'
      AND NOT EXISTS (
        SELECT 1 FROM MESSAGE_DELETE md
        WHERE md.MESSAGE_ID = m.MESSAGE_ID AND md.USER_ID = :userId
      )
    `;

    // 1. Fetch recent attachments; decrypt FILE_PATH (URL) before separating media vs documents
    const attachmentsSql = `
      SELECT
        a.ATTACHMENT_ID,
        a.MESSAGE_ID,
        a.FILE_NAME,
        a.FILE_PATH AS URL,
        a.FILE_TYPE,
        a.FILE_SIZE,
        m.MESSAGE_TYPE,
        m.SENT_AT,
        u.FULL_NAME AS SENDER_FULL_NAME,
        u.USERNAME AS SENDER_USERNAME
      FROM ATTACHMENT a
      JOIN MESSAGE m ON a.MESSAGE_ID = m.MESSAGE_ID
      JOIN USERS u ON m.SENDER_ID = u.USER_ID
      WHERE ${baseVisibilityFilter}
      ORDER BY m.SENT_AT DESC, m.MESSAGE_ID DESC, a.ATTACHMENT_ID DESC
      FETCH FIRST 100 ROWS ONLY
    `;

    // 2. Fetch recent non-empty text messages; decrypt MESSAGE_TEXT before extracting links
    const linksSql = `
      SELECT
        m.MESSAGE_ID,
        m.MESSAGE_TEXT,
        m.SENT_AT,
        u.FULL_NAME AS SENDER_FULL_NAME,
        u.USERNAME AS SENDER_USERNAME
      FROM MESSAGE m
      JOIN USERS u ON m.SENDER_ID = u.USER_ID
      WHERE ${baseVisibilityFilter}
        AND m.MESSAGE_TEXT IS NOT NULL
      ORDER BY m.SENT_AT DESC, m.MESSAGE_ID DESC
      FETCH FIRST 250 ROWS ONLY
    `;

    const binds = { chatId: Number(chatId), userId: Number(userId) };
    const [attachmentsRes, linksRes] = await Promise.all([
      connection.execute(attachmentsSql, binds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
      }),
      connection.execute(linksSql, binds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
      }),
    ]);

    const mediaExtRegex =
      /\.(jpg|jpeg|png|gif|webp|heic|mp4|mov|m4v|webm|mkv)(\?|$)/i;
    const media = [];
    const docs = [];

    for (const row of attachmentsRes.rows || []) {
      const decryptedUrl = row.URL ? decryptText(row.URL) : "";
      const item = { ...row, URL: decryptedUrl };
      const msgType = String(row.MESSAGE_TYPE || "").toUpperCase();
      const fileType = String(row.FILE_TYPE || "").toLowerCase();

      const isMedia =
        msgType === "IMAGE" ||
        msgType === "VIDEO" ||
        fileType.startsWith("image/") ||
        fileType.startsWith("video/") ||
        mediaExtRegex.test(decryptedUrl) ||
        mediaExtRegex.test(String(row.FILE_NAME || ""));

      if (isMedia) {
        if (media.length < 10) {
          media.push(item);
        }
      } else if (docs.length < 10) {
        const { MESSAGE_TYPE, ...docItem } = item;
        docs.push(docItem);
      }

      if (media.length >= 10 && docs.length >= 10) break;
    }

    const urlRegex = /((?:https?:\/\/|www\.)[^\s<>"')]+)/gi;
    const extractedLinks = [];

    for (const row of linksRes.rows || []) {
      const text = row.MESSAGE_TEXT
        ? String(decodeChatMessageText(row.MESSAGE_TEXT))
        : "";
      if (!text) continue;

      const matches = text.match(urlRegex) || [];
      for (let idx = 0; idx < matches.length; idx += 1) {
        if (extractedLinks.length >= 15) break;
        const rawUrl = matches[idx];
        const normalizedUrl = /^https?:\/\//i.test(rawUrl)
          ? rawUrl
          : `https://${rawUrl}`;
        extractedLinks.push({
          id: `${row.MESSAGE_ID}-${idx}`,
          messageId: row.MESSAGE_ID,
          url: normalizedUrl,
          displayUrl: rawUrl,
          contextText: text,
          senderName: row.SENDER_FULL_NAME || row.SENDER_USERNAME || "User",
          sentAt: row.SENT_AT,
        });
      }
      if (extractedLinks.length >= 15) break;
    }

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          media,
          links: extractedLinks,
          docs,
        }),
      );
    }
  } catch (err) {
    console.error("Shared Resources Error:", err);
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(
        JSON.stringify({
          error: "Failed to load shared media, links, and docs",
        }),
      );
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// GET /api/chats/:chatId/starred?limit=10&beforeStarId=...
// Returns 10 starred messages at a time for the logged-in user in this chat
export async function handleGetStarredMessages(req, res, chatId) {
  const userId = req.user?.userId || req.userId;
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const limit = Math.min(
    Math.max(parseInt(parsedUrl.searchParams.get("limit"), 10) || 10, 1),
    30,
  );
  const beforeStarId = parsedUrl.searchParams.get("beforeStarId")
    ? Number(parsedUrl.searchParams.get("beforeStarId"))
    : null;

  let connection;
  try {
    connection = await getConnection();

    const fetchLimit = limit + 1;
    const binds = {
      userId: Number(userId),
      fetchLimit,
    };

    if (chatId != null) binds.chatId = Number(chatId);

    let cursorClause = "";
    if (beforeStarId) {
      cursorClause = "AND sm.STAR_ID < :beforeStarId";
      binds.beforeStarId = beforeStarId;
    }

    const sql = `
      SELECT
        sm.STAR_ID,
        sm.STARRED_AT,
        m.MESSAGE_ID,
        m.CHAT_ID,
        m.SENDER_ID,
        u.USERNAME AS SENDER_USERNAME,
        u.FULL_NAME AS SENDER_FULL_NAME,
        u.PROFILE_PICTURE AS SENDER_PROFILE_PICTURE,
        m.MESSAGE_TEXT,
        m.MESSAGE_TYPE,
        m.REPLY_TO,
        m.IS_FORWARDED,
        m.IS_EDITED,
        m.SENT_AT,
        'Y' AS IS_STARRED
      FROM STARRED_MESSAGE sm
      JOIN MESSAGE m ON sm.MESSAGE_ID = m.MESSAGE_ID
      JOIN USERS u ON m.SENDER_ID = u.USER_ID
      WHERE sm.USER_ID = :userId
        ${chatId == null ? "" : "AND sm.CHAT_ID = :chatId"}
        AND NOT EXISTS (
          SELECT 1 FROM MESSAGE_DELETE md WHERE md.MESSAGE_ID = m.MESSAGE_ID AND md.USER_ID = :userId
        )
        AND ${audienceFilter("MESSAGE", "m.MESSAGE_ID")}
        AND NVL(m.DELETED_FOR_ALL, 'N') = 'N'
        AND EXISTS (
          SELECT 1 FROM CHAT_MEMBER active_member
          WHERE active_member.CHAT_ID = m.CHAT_ID AND active_member.USER_ID = :userId
            AND active_member.LEFT_AT IS NULL
        )
        ${cursorClause}
      ORDER BY sm.STAR_ID DESC
      FETCH FIRST :fetchLimit ROWS ONLY
    `;

    const result = await connection.execute(sql, binds, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    });

    let rows = result.rows || [];
    const hasMore = rows.length > limit;
    if (hasMore) {
      rows = rows.slice(0, limit);
    }

    for (const r of rows) {
      if (r.MESSAGE_TEXT) {
        const noticeType = getNoticeMessageType(r.MESSAGE_TEXT);
        if (noticeType) r.MESSAGE_TYPE = noticeType;
        r.MESSAGE_TEXT = decodeChatMessageText(r.MESSAGE_TEXT);
      }
    }

    if (rows.length > 0) {
      const messageIds = rows.map((r) => r.MESSAGE_ID);
      const attachmentSql = `
        SELECT
          ATTACHMENT_ID,
          MESSAGE_ID,
          FILE_NAME,
          FILE_PATH AS URL,
          FILE_TYPE,
          FILE_SIZE
        FROM ATTACHMENT
        WHERE MESSAGE_ID IN (${messageIds.map((_, i) => `:id${i}`).join(",")})
      `;
      const attBinds = {};
      messageIds.forEach((id, i) => {
        attBinds[`id${i}`] = id;
      });

      const attRes = await connection.execute(attachmentSql, attBinds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
      });

      const attMap = {};
      for (const att of attRes.rows || []) {
        if (att.URL) {
          att.URL = decryptText(att.URL);
        }
        if (!attMap[att.MESSAGE_ID]) attMap[att.MESSAGE_ID] = [];
        attMap[att.MESSAGE_ID].push(att);
      }

      rows.forEach((r) => {
        r.ATTACHMENTS = attMap[r.MESSAGE_ID] || [];
      });
    }

    const nextCursor = rows.length > 0 ? rows[rows.length - 1].STAR_ID : null;

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          messages: rows,
          hasMore,
          nextCursor,
        }),
      );
    }
  } catch (err) {
    console.error("Get Starred Messages Error:", err);
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(
        JSON.stringify({ error: "Failed to load starred messages" }),
      );
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}

// PUT / PATCH / POST /api/chats/:chatId/wallpaper
export async function handleUpdateChatWallpaper(req, res, chatId) {
  const userId = req.user?.userId || req.userId;
  const numericChatId = Number(chatId);
  const wallpaper = normalizeWallpaper(req.body?.wallpaper);

  if (
    !Number.isSafeInteger(numericChatId) ||
    numericChatId <= 0 ||
    !wallpaper
  ) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "Invalid wallpaper payload." }));
    }
    return;
  }

  const serializedWallpaper =
    wallpaper.type === "default" ? null : JSON.stringify(wallpaper);

  if (serializedWallpaper && serializedWallpaper.length > 1000) {
    if (!res.headersSent) {
      res.writeHead(400);
      return res.end(
        JSON.stringify({ error: "Wallpaper configuration is too long." }),
      );
    }
    return;
  }

  let connection;
  try {
    connection = await getConnection();

    const memberCheck = await connection.execute(
      `SELECT u.FULL_NAME, u.USERNAME
       FROM CHAT c
       JOIN CHAT_MEMBER cm ON cm.CHAT_ID = c.CHAT_ID
       JOIN USERS u ON u.USER_ID = cm.USER_ID
       WHERE c.CHAT_ID = :chatId AND cm.USER_ID = :userId AND cm.LEFT_AT IS NULL
       FOR UPDATE OF c.WALLPAPER`,
      { chatId: numericChatId, userId: Number(userId) },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );

    const actor = memberCheck.rows?.[0];
    if (!actor) {
      if (!res.headersSent) {
        res.writeHead(403);
        return res.end(JSON.stringify({ error: "Not a member of this chat." }));
      }
      return;
    }

    const current = await connection.execute(
      `SELECT WALLPAPER FROM CHAT WHERE CHAT_ID = :chatId`,
      { chatId: numericChatId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const previousWallpaper = readStoredWallpaper(current.rows[0].WALLPAPER);
    if (JSON.stringify(previousWallpaper) !== JSON.stringify(wallpaper)) {
      const messageText = formatWallpaperNotice(
        actor.FULL_NAME || actor.USERNAME || "A member",
        wallpaper,
      );
      const result = await connection.execute(
        `INSERT INTO MESSAGE (CHAT_ID, SENDER_ID, MESSAGE_TEXT, MESSAGE_TYPE)
         VALUES (:chatId, :senderId, :messageText, 'TEXT')
         RETURNING MESSAGE_ID INTO :messageId`,
        {
          chatId: numericChatId,
          senderId: Number(userId),
          messageText: encodeWallpaperNotice(messageText),
          messageId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        },
      );
      const messageId = result.outBinds.messageId[0];

      await connection.execute(
        `UPDATE CHAT SET WALLPAPER = :wallpaper, LAST_MESSAGE_ID = :messageId
         WHERE CHAT_ID = :chatId`,
        { wallpaper: serializedWallpaper, messageId, chatId: numericChatId },
      );
      await connection.execute(
        `INSERT INTO MESSAGE_STATUS (MESSAGE_ID, USER_ID, STATUS)
         VALUES (:messageId, :senderId, 'SENT')`,
        { messageId, senderId: Number(userId) },
      );
      await connection.commit();

      try {
        await notifyChatListChanged(connection, numericChatId);
        const room = getIO().to(`chat_${numericChatId}`);
        room.emit("chat_wallpaper_updated", {
          chatId: numericChatId,
          wallpaper,
        });
        room.emit("receive_message", {
          MESSAGE_ID: messageId,
          CHAT_ID: numericChatId,
          SENDER_ID: Number(userId),
          SENDER_FULL_NAME: actor.FULL_NAME,
          SENDER_USERNAME: actor.USERNAME,
          MESSAGE_TEXT: messageText,
          MESSAGE_TYPE: WALLPAPER_CHANGE_TYPE,
          SENT_AT: new Date().toISOString(),
        });
      } catch (socketError) {
        console.warn("Wallpaper change broadcast failed:", socketError.message);
      }
    }

    if (!res.headersSent) {
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, wallpaper }));
    }
  } catch (err) {
    console.error("Update wallpaper error:", err);
    if (!res.headersSent) {
      markDatabaseError(res, err);
      res.writeHead(500);
      return res.end(
        JSON.stringify({ error: "Failed to update chat wallpaper." }),
      );
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {}
    }
  }
}
