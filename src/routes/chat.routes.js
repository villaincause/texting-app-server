import { handleGroupRoles } from "../controllers/groupRoles.controller.js";
import { authenticateToken } from "../middleware/auth.js";
import {
  updateGroupMember,
  updateGroupProfile,
} from "../controllers/groupSettings.controller.js";
import {
  handleCreateOrGetDirectChat,
  handleGetUserChats,
  handleGetGroupMembers,
  handleAddGroupMember,
  handleLeaveGroup,
  handleGetChatSharedResources,
  handleGetStarredMessages,
  handleUpdateChatWallpaper,
} from "../controllers/chat.controller.js";
import {
  handleGetNotices,
  handleCreateNotice,
  handleGetAssignments,
  handleCreateAssignment,
  handleUpdateAssignment,
  handleDeleteAssignment,
  handleSubmitAssignment,
  handleGetAssignmentSubmissions,
  handleRejectSubmission,
} from "../controllers/info.controller.js";

// routes chat requests to their handlers
export async function handleChatRoutes(req, res) {
  const parsedUrl = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`,
  );
  const pathname = parsedUrl.pathname;

  if (
    !pathname.startsWith("/api/chats") &&
    !pathname.startsWith("/api/assignments")
  ) {
    return false;
  }

  const user = authenticateToken(req, res);
  if (!user) return true;

  const roles = pathname.match(
    /^\/api\/chats\/(\d+)\/roles(?:\/(members\/)?(\d+))?\/?$/,
  );
  if (
    roles &&
    (roles[3]
      ? roles[2]
        ? req.method === "PATCH"
        : ["PATCH", "DELETE"].includes(req.method)
      : ["GET", "POST"].includes(req.method))
  ) {
    await handleGroupRoles(
      req,
      res,
      Number(roles[1]),
      roles[2] ? "member" : "role",
      Number(roles[3]),
    );
    return true;
  }

  const groupMatch = pathname.match(/^\/api\/chats\/(\d+)\/group\/?$/);
  if (groupMatch && req.method === "PATCH") {
    await updateGroupProfile(req, res, Number(groupMatch[1]));
    return true;
  }

  const memberMatch = pathname.match(
    /^\/api\/chats\/(\d+)\/members\/(\d+)\/?$/,
  );
  if (memberMatch && (req.method === "PATCH" || req.method === "DELETE")) {
    await updateGroupMember(
      req,
      res,
      Number(memberMatch[1]),
      Number(memberMatch[2]),
    );
    return true;
  }

  if (
    (pathname === "/api/chats" || pathname === "/api/chats/") &&
    req.method === "POST"
  ) {
    await handleCreateOrGetDirectChat(req, res);
    return true;
  }

  if (
    (pathname === "/api/chats" || pathname === "/api/chats/") &&
    req.method === "GET"
  ) {
    await handleGetUserChats(req, res);
    return true;
  }

  // POST or DELETE /api/chats/:chatId/leave (Exit group)
  const leaveMatch = pathname.match(/^\/api\/chats\/([^\/]+)\/leave\/?$/);
  if (leaveMatch && (req.method === "POST" || req.method === "DELETE")) {
    await handleLeaveGroup(req, res, leaveMatch[1]);
    return true;
  }

  // PUT / PATCH / POST /api/chats/:chatId/wallpaper
  const wallpaperMatch = pathname.match(
    /^\/api\/chats\/([^\/]+)\/wallpaper\/?$/,
  );
  if (
    wallpaperMatch &&
    (req.method === "PUT" || req.method === "PATCH" || req.method === "POST")
  ) {
    await handleUpdateChatWallpaper(req, res, wallpaperMatch[1]);
    return true;
  }

  // GET /api/chats/:chatId/shared-resources (Media, Links, Docs)
  const sharedResourcesMatch = pathname.match(
    /^\/api\/chats\/([^\/]+)\/shared-resources\/?$/,
  );
  if (sharedResourcesMatch && req.method === "GET") {
    await handleGetChatSharedResources(req, res, sharedResourcesMatch[1]);
    return true;
  }

  if (pathname === "/api/chats/starred" && req.method === "GET") {
    await handleGetStarredMessages(req, res);
    return true;
  }

  // GET /api/chats/:chatId/starred (Paginated 10 starred messages)
  const starredMatch = pathname.match(/^\/api\/chats\/([^\/]+)\/starred\/?$/);
  if (starredMatch && req.method === "GET") {
    await handleGetStarredMessages(req, res, starredMatch[1]);
    return true;
  }

  const noticeMatch = pathname.match(/^\/api\/chats\/([^\/]+)\/notices\/?$/);
  if (noticeMatch) {
    const chatId = noticeMatch[1];
    if (req.method === "GET") {
      await handleGetNotices(req, res, chatId);
      return true;
    }
    if (req.method === "POST") {
      await handleCreateNotice(req, res, chatId);
      return true;
    }
  }

  const assignmentMatch = pathname.match(
    /^\/api\/chats\/([^\/]+)\/assignments\/?$/,
  );
  if (assignmentMatch) {
    const chatId = assignmentMatch[1];
    if (req.method === "GET") {
      await handleGetAssignments(req, res, chatId);
      return true;
    }
    if (req.method === "POST") {
      await handleCreateAssignment(req, res, chatId);
      return true;
    }
  }

  const assignmentByIdMatch = pathname.match(/^\/api\/assignments\/(\d+)\/?$/);
  if (assignmentByIdMatch) {
    const assignmentId = Number(assignmentByIdMatch[1]);
    if (req.method === "PATCH") {
      await handleUpdateAssignment(req, res, assignmentId);
      return true;
    }
    if (req.method === "DELETE") {
      await handleDeleteAssignment(req, res, assignmentId);
      return true;
    }
  }

  const rejectSubmissionMatch = pathname.match(
    /^\/api\/assignments\/(\d+)\/submissions\/(\d+)\/reject\/?$/,
  );
  if (rejectSubmissionMatch && req.method === "POST") {
    await handleRejectSubmission(
      req,
      res,
      Number(rejectSubmissionMatch[1]),
      Number(rejectSubmissionMatch[2]),
    );
    return true;
  }

  const submissionsMatch = pathname.match(
    /^\/api\/assignments\/([^\/]+)\/submissions\/?$/,
  );
  if (submissionsMatch && req.method === "GET") {
    await handleGetAssignmentSubmissions(req, res, submissionsMatch[1]);
    return true;
  }

  const submissionMatch = pathname.match(
    /^\/api\/assignments\/([^\/]+)\/submit\/?$/,
  );
  if (submissionMatch && req.method === "POST") {
    await handleSubmitAssignment(req, res, submissionMatch[1]);
    return true;
  }

  // DELETE /api/chats/:chatId/members/me (Leave group)
  const leaveMemberMeMatch = pathname.match(
    /^\/api\/chats\/([^\/]+)\/members\/me\/?$/,
  );
  if (leaveMemberMeMatch && req.method === "DELETE") {
    await handleLeaveGroup(req, res, leaveMemberMeMatch[1]);
    return true;
  }

  const membersMatch = pathname.match(/^\/api\/chats\/([^\/]+)\/members\/?$/);
  if (membersMatch) {
    const chatId = membersMatch[1];

    if (req.method === "GET") {
      await handleGetGroupMembers(req, res, chatId);
      return true;
    }

    if (req.method === "POST") {
      await handleAddGroupMember(req, res, chatId);
      return true;
    }
  }

  return false;
}
