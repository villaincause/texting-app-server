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
import {
  checkSoleAdminGuard,
  getMemberPermissions,
} from "../utils/groupRoles.js";
import {
  emitGroupActivity,
  getUserDisplayName,
  insertGroupActivity,
} from "../utils/systemActivity.js";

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
    if (!role) {
      return respond(res, 403, {
        error: "You are not a member of this group.",
      });
    }
    const permissions = await getMemberPermissions(
      connection,
      chatId,
      userId,
      role,
    );

    const {
      status,
      data,
      removedUserId,
      chatMessage,
      notifications,
      activity,
      messagingUpdate,
    } = await edit(connection, options, role, userId, permissions);
    if (status !== 200) {
      await connection.rollback();
      return respond(res, status, data);
    }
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
    if (activity) {
      emitGroupActivity(chatId, activity);
    }
    if (messagingUpdate) {
      try {
        getIO().to(`chat_${chatId}`).emit("group_messaging_updated", messagingUpdate);
      } catch (error) {
        console.warn("Group messaging update broadcast failed:", error.message);
      }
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
  const { description, profilePicture, restrictMessaging } = req.body || {};
  const hasDescription = description !== undefined;
  const hasProfilePicture = profilePicture !== undefined;
  const hasRestrictMessaging = restrictMessaging !== undefined;
  if (!hasDescription && !hasProfilePicture && !hasRestrictMessaging) {
    return respond(res, 400, {
      error: "Provide a group description, photo, or messaging setting.",
    });
  }
  let nextRestrictFlag = null;
  if (hasRestrictMessaging) {
    if (restrictMessaging === true || restrictMessaging === "Y") {
      nextRestrictFlag = "Y";
    } else if (restrictMessaging === false || restrictMessaging === "N") {
      nextRestrictFlag = "N";
    } else {
      return respond(res, 400, {
        error: "restrictMessaging must be a boolean or 'Y'/'N'.",
      });
    }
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
  if (hasRestrictMessaging) {
    fields.RESTRICT_MESSAGING = nextRestrictFlag;
    fields.restrictMessaging = nextRestrictFlag === "Y";
  }

  return editGroup(
    req,
    res,
    chatId,
    async (connection, options, role, userId) => {
      if (role !== "ADMIN") {
        return {
          status: 403,
          data: { error: "Only group admins can make this change." },
        };
      }
      const { rows } = await connection.execute(
        "SELECT DESCRIPTION, PROFILE_PICTURE, RESTRICT_MESSAGING FROM GROUP_METADATA WHERE CHAT_ID = :chatId",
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
      const restrictChanged =
        hasRestrictMessaging &&
        nextRestrictFlag !== (previous.RESTRICT_MESSAGING || "N");
      if (!changes.length && !restrictChanged) {
        return { status: 200, data: fields };
      }

      await connection.execute(
        `UPDATE GROUP_METADATA SET
         DESCRIPTION = CASE WHEN :updateDescription = 1 THEN :description ELSE DESCRIPTION END,
         PROFILE_PICTURE = COALESCE(:profilePicture, PROFILE_PICTURE),
         RESTRICT_MESSAGING = CASE WHEN :updateRestrict = 1 THEN :restrictMessaging ELSE RESTRICT_MESSAGING END
       WHERE CHAT_ID = :chatId`,
        {
          chatId,
          updateDescription: Number(hasDescription),
          description: fields.GROUP_DESCRIPTION ?? null,
          profilePicture: profilePicture ?? null,
          updateRestrict: Number(hasRestrictMessaging),
          restrictMessaging: nextRestrictFlag ?? "N",
        },
        options,
      );
      const messagingUpdate = restrictChanged
        ? { chatId, restrictMessaging: nextRestrictFlag === "Y" }
        : undefined;
      if (!changes.length) {
        return { status: 200, data: fields, messagingUpdate };
      }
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
      return {
        status: 200,
        data: fields,
        chatMessage,
        notifications,
        messagingUpdate,
      };
    },
  );
}

// updates group member role, admin title, or removes a member
export async function updateGroupMember(req, res, chatId, targetUserId) {
  const remove = req.method === "DELETE";
  const hasRole = !remove && req.body?.role !== undefined;
  const hasAdminTitle = !remove && req.body?.adminTitle !== undefined;

  if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
    return respond(res, 400, { error: "Invalid member update." });
  }
  if (!remove && !hasRole && !hasAdminTitle) {
    return respond(res, 400, { error: "Invalid member update." });
  }
  if (hasRole && !["ADMIN", "MEMBER"].includes(req.body.role)) {
    return respond(res, 400, { error: "Role must be ADMIN or MEMBER." });
  }

  let normalizedTitle = null;
  if (hasAdminTitle) {
    if (req.body.adminTitle === null) {
      normalizedTitle = null;
    } else if (typeof req.body.adminTitle !== "string") {
      return respond(res, 400, { error: "Invalid admin title." });
    } else {
      const trimmed = req.body.adminTitle.trim();
      if (Array.from(trimmed).length > 40) {
        return respond(res, 400, {
          error: "Admin title must be 40 characters or fewer.",
        });
      }
      normalizedTitle = trimmed || null;
    }
  }

  return editGroup(
    req,
    res,
    chatId,
    async (connection, options, role, userId, permissions) => {
      const isSelf = userId === targetUserId;
      const isAdmin = role === "ADMIN";
      const canManageMembers = isAdmin || Boolean(permissions?.canManageMembers);

      if (remove) {
        if (!isSelf && !canManageMembers) {
          return {
            status: 403,
            data: { error: "Only group admins can remove members." },
          };
        }
      } else if (!isAdmin) {
        return {
          status: 403,
          data: { error: "Only group admins can update member roles." },
        };
      }

      const binds = { chatId, targetUserId };
      const target = await connection.execute(
        "SELECT ROLE, ADMIN_TITLE FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :targetUserId AND LEFT_AT IS NULL",
        binds,
        options,
      );
      const member = target.rows[0];
      if (!member) {
        return { status: 404, data: { error: "Group member not found." } };
      }

      if (remove) {
        if (!isSelf && !isAdmin && member.ROLE === "ADMIN") {
          return {
            status: 403,
            data: { error: "You cannot remove a group admin." },
          };
        }
        const blocked = await checkSoleAdminGuard(
          connection,
          options,
          chatId,
          targetUserId,
        );
        if (blocked) return blocked;

        await connection.execute(
          "DELETE FROM CHAT_MEMBER WHERE CHAT_ID = :chatId AND USER_ID = :targetUserId AND LEFT_AT IS NULL",
          binds,
          options,
        );
        let activity = null;
        if (!isSelf) {
          const actorName = await getUserDisplayName(connection, userId, options);
          const targetName = await getUserDisplayName(
            connection,
            targetUserId,
            options,
          );
          activity = await insertGroupActivity(connection, {
            chatId,
            senderId: userId,
            text: `${actorName} removed ${targetName}.`,
            excludeUserId: userId,
          });
        }
        return {
          status: 200,
          data: { removed: true },
          removedUserId: targetUserId,
          activity,
        };
      }

      const nextRole = hasRole ? req.body.role : member.ROLE;
      if (member.ROLE === "ADMIN" && nextRole === "MEMBER") {
        const blocked = await checkSoleAdminGuard(
          connection,
          options,
          chatId,
          targetUserId,
        );
        if (blocked) return blocked;
      }
      if (hasAdminTitle && nextRole !== "ADMIN") {
        return {
          status: 400,
          data: { error: "Admin title can only be set for admins." },
        };
      }

      const nextTitle =
        nextRole === "MEMBER"
          ? null
          : hasAdminTitle
            ? normalizedTitle
            : member.ADMIN_TITLE ?? null;

      await connection.execute(
        `UPDATE CHAT_MEMBER
         SET ROLE = :nextRole, ADMIN_TITLE = :nextTitle
         WHERE CHAT_ID = :chatId AND USER_ID = :targetUserId AND LEFT_AT IS NULL`,
        { ...binds, nextRole, nextTitle },
        options,
      );
      return {
        status: 200,
        data: { role: nextRole, adminTitle: nextTitle },
      };
    },
  );
}
