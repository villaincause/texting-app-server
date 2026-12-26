import oracledb from "oracledb";
import { getConnection } from "../config/database.js";
import { config } from "../config/env.js";
import { getIO, notifyChatListChanged } from "../socket/socket.js";
import { markDatabaseError } from "../utils/database-error.js";
import { insertGroupAnnouncementMessage } from "./info.controller.js";
import {
  dispatchGroupNotifications,
  saveGroupNotifications,
} from "../services/notification.service.js";

function respond(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

// edits group
async function editGroup(req, res, chatId, edit) {
  const userId = Number(req.user?.userId || req.userId);
  if (!Number.isSafeInteger(chatId) || chatId <= 0) {
    return respond(res, 400, { error: "Invalid group ID." });
  }

  let connection;
  try {
    connection = await getConnection();
    const options = {
      autoCommit: false,
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    };
    // serialize changes with group exits so roles stay valid during each edit
    const group = await connection.execute(
      "SELECT CHAT_ID FROM CHAT WHERE CHAT_ID = :chatId AND CHAT_TYPE = 'GROUP' FOR UPDATE",
      { chatId },
      options,
    );
    if (!group.rows.length)
      return respond(res, 404, { error: "Group not found." });

    const actor = await connection.execute(
      "SELECT ROLE FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :userId AND LEFT_AT IS NULL",
      { chatId, userId },
      options,
    );
    const role = actor.rows[0]?.ROLE;
    if (role !== "OWNER" && role !== "ADMIN") {
      return respond(res, 403, {
        error: "Only group admins can make this change.",
      });
    }

    const { status, data, removedUserId, chatMessage, notifications } =
      await edit(connection, options, role, userId);
    if (status !== 200) return respond(res, status, data);
    await connection.commit();

    if (chatMessage) {
      try {
        const room = getIO().to(`chat_${chatId}`);
        room.emit("receive_message", chatMessage);
        room.emit("group_profile_updated", { chatId, ...data });
      } catch (error) {
        console.warn("Group update broadcast failed:", error.message);
      }
      dispatchGroupNotifications(notifications);
    }
    if (removedUserId) {
      try {
        const io = getIO();
        const userRoom = io.in(`user_${removedUserId}`);
        userRoom.socketsLeave(`chat_${chatId}`);
        userRoom.emit("group_member_removed", { chatId });
        userRoom.emit("chat_list_changed");
      } catch (error) {
        console.warn("Group removal notification failed:", error.message);
      }
    }
    await notifyChatListChanged(connection, chatId);
    return respond(res, status, data);
  } catch (error) {
    console.error("Group update failed:", error.message);
    markDatabaseError(res, error);
    return respond(res, 500, { error: "Unable to update the group." });
  } finally {
    if (connection) await connection.close();
  }
}

// updates group profile
export async function updateGroupProfile(req, res, chatId) {
  const { description, profilePicture } = req.body || {};
  const hasDescription = description !== undefined;
  const hasProfilePicture = profilePicture !== undefined;
  if (!hasDescription && !hasProfilePicture) {
    return respond(res, 400, {
      error: "Provide a group description or photo.",
    });
  }
  if (
    hasDescription &&
    (typeof description !== "string" ||
      Buffer.byteLength(description.trim()) > 500)
  ) {
    return respond(res, 400, {
      error: "Group description must fit within 500 bytes.",
    });
  }
  if (
    hasProfilePicture &&
    (typeof profilePicture !== "string" ||
      profilePicture.length > 500 ||
      !config.CLOUDINARY_CLOUD_NAME ||
      !profilePicture.startsWith(
        `https://res.cloudinary.com/${config.CLOUDINARY_CLOUD_NAME}/image/upload/`,
      ) ||
      !profilePicture.includes("/texting-app/"))
  ) {
    return respond(res, 400, {
      error: "Choose a photo using the image picker.",
    });
  }

  const fields = {};
  if (hasDescription) {
    fields.GROUP_DESCRIPTION = description.trim() || null;
  }
  if (hasProfilePicture) {
    fields.GROUP_PROFILE_PICTURE = profilePicture;
  }

  return editGroup(
    req,
    res,
    chatId,
    async (connection, options, role, userId) => {
      const { rows } = await connection.execute(
        "SELECT DESCRIPTION, PROFILE_PICTURE FROM GROUP_METADATA WHERE CHAT_ID = :chatId",
        { chatId },
        options,
      );
      const previous = rows[0];
      if (!previous)
        return { status: 404, data: { error: "Group settings not found." } };

      const changes = [];
      if (hasDescription && fields.GROUP_DESCRIPTION !== previous.DESCRIPTION) {
        changes.push("description");
      }
      if (hasProfilePicture && profilePicture !== previous.PROFILE_PICTURE) {
        changes.push("photo");
      }
      if (!changes.length) return { status: 200, data: fields };

      await connection.execute(
        `UPDATE GROUP_METADATA SET
         DESCRIPTION = CASE WHEN :updateDescription = 1 THEN :description ELSE DESCRIPTION END,
         PROFILE_PICTURE = COALESCE(:profilePicture, PROFILE_PICTURE)
       WHERE CHAT_ID = :chatId`,
        {
          chatId,
          updateDescription: Number(hasDescription),
          description: fields.GROUP_DESCRIPTION ?? null,
          profilePicture: profilePicture ?? null,
        },
        options,
      );
      const messageText = `Updated the group ${changes.join(" and ")}.`;
      const chatMessage = await insertGroupAnnouncementMessage(connection, {
        chatId,
        senderId: userId,
        messageText,
        type: "TEXT",
      });
      const senderName =
        chatMessage.SENDER_FULL_NAME ||
        chatMessage.SENDER_USERNAME ||
        "A group admin";
      const notifications = await saveGroupNotifications(connection, {
        chatId,
        type: "GROUP_UPDATE",
        body: `${senderName} ${messageText.toLowerCase()}`,
      });
      return { status: 200, data: fields, chatMessage, notifications };
    },
  );
}

// updates group member
export async function updateGroupMember(req, res, chatId, targetUserId) {
  const remove = req.method === "DELETE";
  if (
    !Number.isSafeInteger(targetUserId) ||
    targetUserId <= 0 ||
    (!remove && req.body?.role !== "ADMIN")
  ) {
    return respond(res, 400, { error: "Invalid member update." });
  }

  return editGroup(
    req,
    res,
    chatId,
    async (connection, options, role, userId) => {
      if (userId === targetUserId) {
        return {
          status: 403,
          data: { error: "You can only manage other members." },
        };
      }
      const binds = { chatId, targetUserId };
      const target = await connection.execute(
        "SELECT ROLE FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :targetUserId AND LEFT_AT IS NULL",
        binds,
        options,
      );
      const member = target.rows[0];
      if (!member)
        return { status: 404, data: { error: "Group member not found." } };
      if (
        member.ROLE === "OWNER" ||
        (remove && member.ROLE === "ADMIN" && role !== "OWNER")
      ) {
        return {
          status: 403,
          data: { error: "You cannot manage this member." },
        };
      }

      const where =
        "WHERE CHAT_ID = :chatId AND USER_ID = :targetUserId AND LEFT_AT IS NULL";
      await connection.execute(
        remove
          ? `DELETE FROM CHAT_MEMBER ${where}`
          : `UPDATE CHAT_MEMBER SET ROLE = 'ADMIN' ${where}`,
        binds,
        options,
      );
      return remove
        ? { status: 200, data: { removed: true }, removedUserId: targetUserId }
        : { status: 200, data: { role: "ADMIN" } };
    },
  );
}
