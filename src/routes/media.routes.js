import {
  handleGenerateUploadSignature,
  handleGetMediaFile,
  handleUploadProfilePicture,
} from "../controllers/media.controller.js";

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

  // Generate Cloudinary upload signature
  if (pathname === "/api/media/signature" && req.method === "POST") {
    await handleGenerateUploadSignature(req, res);
    return true;
  }

  // Upload profile picture
  if (pathname === "/api/media/profile-picture" && req.method === "POST") {
    await handleUploadProfilePicture(req, res);
    return true;
  }

  return false;
};
