import { authenticateToken } from "../middleware/auth.js";
import { authorizeMediaRequest } from "../middleware/mediaAuth.js";
import { handleUploadAttachment } from "../controllers/attachmentUpload.controller.js";
import { createMediaToken } from "../utils/mediaToken.js";
import {
  handleGetMediaFile,
  handleUploadProfilePicture,
} from "../controllers/media.controller.js";

// routes media requests to their handlers
export const handleMediaRoutes = async (req, res) => {
  // Remove the query string, if one exists.
  const pathname = req.url.split("?")[0];

  // Issue a short-lived media read token for the signed-in user
  if (pathname === "/api/media/token" && req.method === "GET") {
    if (!authenticateToken(req, res)) return true;
    const issued = createMediaToken(req.user?.userId);
    if (!issued) {
      res.writeHead(500);
      res.end(
        JSON.stringify({ error: "Media token signing is not configured." }),
      );
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(issued));
    return true;
  }

  // Proxy / download / stream media file (e.g. PDFs or private Cloudinary files)
  if (
    (pathname === "/api/media/file" ||
      pathname === "/api/media/download" ||
      pathname === "/api/media/proxy") &&
    req.method === "GET"
  ) {
    if (!authorizeMediaRequest(req, res)) return true;
    await handleGetMediaFile(req, res);
    return true;
  }

  if (pathname === "/api/media/attachments" && req.method === "POST") {
    if (authenticateToken(req, res)) await handleUploadAttachment(req, res);
    else req.resume();
    return true;
  }

  // Upload profile picture
  if (pathname === "/api/media/profile-picture" && req.method === "POST") {
    await handleUploadProfilePicture(req, res);
    return true;
  }

  return false;
};
