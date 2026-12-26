import { authenticateToken } from "../middleware/auth.js";
import { handleUploadAttachment } from "../controllers/attachmentUpload.controller.js";
import {
  handleGetMediaFile,
  handleUploadProfilePicture,
} from "../controllers/media.controller.js";

// routes media requests to their handlers
export const handleMediaRoutes = async (req, res) => {
  // Remove the query string, if one exists.
  const pathname = req.url.split("?")[0];

  // Proxy / download / stream media file (e.g. PDFs or private Cloudinary files)
  if (
    (pathname === "/api/media/file" ||
      pathname === "/api/media/download" ||
      pathname === "/api/media/proxy") &&
    req.method === "GET"
  ) {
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
