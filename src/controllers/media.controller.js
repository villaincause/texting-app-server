import { markDatabaseError } from "../utils/database-error.js";
import cloudinary from "../config/cloudinary.js";
import { config } from "../config/env.js";

const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5 MB

const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

// Existing Cloudinary signature endpoint.
export const handleGenerateUploadSignature = async (req, res) => {
  try {
    const timestamp = Math.round(Date.now() / 1000);
    const folder = "texting-app";

    const signature = cloudinary.utils.api_sign_request(
      {
        timestamp,
        folder,
      },
      config.CLOUDINARY_API_SECRET,
    );

    res.writeHead(200);

    return res.end(
      JSON.stringify({
        success: true,
        cloudName: config.CLOUDINARY_CLOUD_NAME,
        apiKey: config.CLOUDINARY_API_KEY,
        timestamp,
        folder,
        signature,
      }),
    );
  } catch (error) {
    console.error("Cloudinary signature error:", error);

    markDatabaseError(res, error);
    res.writeHead(500);

    return res.end(
      JSON.stringify({
        success: false,
        message: "Failed to generate upload signature.",
      }),
    );
  }
};

// Stream/proxy media files with proper HTTP 206 byte-range support (iOS CoreMedia) & Cloudinary PDF ACL bypass
export const handleGetMediaFile = async (req, res) => {
  try {
    const parsedUrl = new URL(
      req.url,
      `http://${req.headers.host || "localhost"}`,
    );
    const rawTargetUrl = parsedUrl.searchParams.get("url");
    const customName = parsedUrl.searchParams.get("name") || "";

    if (!rawTargetUrl) {
      if (!res.headersSent) {
        res.writeHead(400);
        return res.end(
          JSON.stringify({ success: false, message: "url parameter is required" }),
        );
      }
      return;
    }

    const decodedTargetUrl = decodeURIComponent(rawTargetUrl);
    let signedDownloadUrl = null;

    if (decodedTargetUrl.includes("res.cloudinary.com")) {
      const match = decodedTargetUrl.match(
        /\/upload\/(?:v\d+\/)?(.+?)\.([a-zA-Z0-9]+)$/,
      );
      if (match) {
        const publicId = match[1];
        const format = match[2];
        let resourceType = "image";
        if (decodedTargetUrl.includes("/video/upload/")) resourceType = "video";
        if (decodedTargetUrl.includes("/raw/upload/")) resourceType = "raw";

        signedDownloadUrl = cloudinary.utils.private_download_url(
          publicId,
          format,
          {
            resource_type: resourceType,
            type: "upload",
          },
        );
      }
    }

    const rangeHeader = req.headers.range;
    const upstreamHeaders = {};
    if (rangeHeader) {
      upstreamHeaders.range = rangeHeader;
    }

    // Try direct CDN URL first (supports native HTTP 206 byte-ranges for iOS video);
    // fall back to signed Cloudinary download URL if direct access fails (e.g., 401 PDF ACL).
    let fetchRes = await fetch(decodedTargetUrl, { headers: upstreamHeaders });

    if (!fetchRes.ok && signedDownloadUrl) {
      fetchRes = await fetch(signedDownloadUrl, { headers: upstreamHeaders });
    }

    if (!fetchRes.ok) {
      if (!res.headersSent) {
        res.writeHead(fetchRes.status);
        return res.end(
          JSON.stringify({
            success: false,
            message: "Failed to retrieve media file",
          }),
        );
      }
      return;
    }

    const contentType =
      fetchRes.headers.get("content-type") || "application/octet-stream";
    const fileName = customName || "attachment";

    res.setHeader("Content-Type", contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Disposition", `inline; filename="${fileName}"`);

    const arrayBuffer = await fetchRes.arrayBuffer();
    const fullBuffer = Buffer.from(arrayBuffer);

    // If client requested a byte range (e.g., iOS AVPlayer "bytes=0-1") and upstream returned 200 OK
    // with the full body instead of 206 Partial Content, slice the exact byte range to prevent CoreMedia -12939
    if (rangeHeader && fetchRes.status === 200) {
      const totalLength = fullBuffer.length;
      const rangeMatch = rangeHeader.match(/bytes=(\d*)-(\d*)/);

      if (rangeMatch) {
        const start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : 0;
        const end = rangeMatch[2]
          ? Math.min(parseInt(rangeMatch[2], 10), totalLength - 1)
          : totalLength - 1;

        if (start >= totalLength || start > end) {
          res.setHeader("Content-Range", `bytes */${totalLength}`);
          res.writeHead(416);
          return res.end();
        }

        const chunk = fullBuffer.subarray(start, end + 1);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${totalLength}`);
        res.setHeader("Content-Length", chunk.length);
        res.writeHead(206);
        return res.end(chunk);
      }
    }

    const contentLength =
      fetchRes.headers.get("content-length") || fullBuffer.length;
    const contentRange = fetchRes.headers.get("content-range");

    if (contentLength) {
      res.setHeader("Content-Length", contentLength);
    }
    if (contentRange) {
      res.setHeader("Content-Range", contentRange);
    }

    const status = fetchRes.status === 206 ? 206 : 200;
    res.writeHead(status);
    return res.end(fullBuffer);
  } catch (error) {
    console.error("Media file proxy error:", error);
    if (!res.headersSent) {
      markDatabaseError(res, error);
      res.writeHead(500);
      return res.end(
        JSON.stringify({
          success: false,
          message: "Server error proxying media file",
        }),
      );
    }
  }
};

// Upload a profile picture from a Base64 JSON request.
export const handleUploadProfilePicture = async (req, res) => {
  try {
    const { image, mimeType } = req.body || {};

    if (!image || typeof image !== "string") {
      res.writeHead(400);

      return res.end(
        JSON.stringify({
          success: false,
          message: "Image data is required.",
        }),
      );
    }

    if (!ALLOWED_IMAGE_TYPES.includes(mimeType)) {
      res.writeHead(400);

      return res.end(
        JSON.stringify({
          success: false,
          message: "Only JPEG, PNG, and WebP images are supported.",
        }),
      );
    }

    // Reject malformed Base64 rather than passing arbitrary data to Cloudinary.
    const base64Pattern =
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

    if (!base64Pattern.test(image)) {
      res.writeHead(400);

      return res.end(
        JSON.stringify({
          success: false,
          message: "Invalid image data.",
        }),
      );
    }

    const imageBuffer = Buffer.from(image, "base64");

    if (!imageBuffer.length) {
      res.writeHead(400);

      return res.end(
        JSON.stringify({
          success: false,
          message: "The image is empty.",
        }),
      );
    }

    if (imageBuffer.length > MAX_IMAGE_SIZE) {
      res.writeHead(413);

      return res.end(
        JSON.stringify({
          success: false,
          message: "Image must be 5 MB or smaller.",
        }),
      );
    }

    // Upload the image to Cloudinary through the backend.
    const uploadResult = await new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: "texting-app",
          resource_type: "image",
        },
        (error, result) => {
          if (error) {
            reject(error);
            return;
          }

          if (!result?.secure_url) {
            reject(new Error("Cloudinary did not return an image URL."));
            return;
          }

          resolve(result);
        },
      );

      uploadStream.on("error", reject);
      uploadStream.end(imageBuffer);
    });

    res.writeHead(200);

    return res.end(
      JSON.stringify({
        success: true,
        secure_url: uploadResult.secure_url,
      }),
    );
  } catch (error) {
    console.error("Profile picture upload error:", error);

    if (!res.headersSent) {
      markDatabaseError(res, error);
      res.writeHead(500);

      return res.end(
        JSON.stringify({
          success: false,
          message: "Failed to upload profile picture.",
        }),
      );
    }
  }
};