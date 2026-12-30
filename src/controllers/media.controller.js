import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { markDatabaseError } from "../utils/database-error.js";
import cloudinary from "../config/cloudinary.js";
import { config } from "../config/env.js";
import { resolveByteRange, sliceByteStream } from "../utils/mediaRange.js";
import { authorizeMediaRequest } from "../middleware/mediaAuth.js";

const MAX_IMAGE_SIZE = 12 * 1024 * 1024; // 12 MB

const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

// Stream/proxy media files with proper HTTP 206 byte-range support (iOS CoreMedia) & Cloudinary PDF ACL bypass
export const handleGetMediaFile = async (req, res) => {
  if (!authorizeMediaRequest(req, res)) return;
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once("close", onClose);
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
          JSON.stringify({
            success: false,
            message: "url parameter is required",
          }),
        );
      }
      return;
    }

    let target;
    try {
      target = new URL(rawTargetUrl);
    } catch {
      res.writeHead(400);
      return res.end(JSON.stringify({ message: "Invalid media URL" }));
    }
    if (
      target.origin !== "https://res.cloudinary.com" ||
      !target.pathname.startsWith(`/${config.CLOUDINARY_CLOUD_NAME}/`) ||
      !/^\/[^/]+\/(?:image|video|raw)\/upload\//.test(target.pathname) ||
      target.username ||
      target.password
    ) {
      res.writeHead(400);
      return res.end(JSON.stringify({ message: "Unsupported media URL" }));
    }
    const decodedTargetUrl = target.href;
    const rangeHeader = req.headers.range;
    const upstreamHeaders = { "accept-encoding": "identity" };
    if (rangeHeader) {
      upstreamHeaders.range = rangeHeader;
    }

    // Try direct CDN URL first (supports native HTTP 206 byte-ranges for iOS video);
    // fall back to signed Cloudinary download URL if direct access fails (e.g., 401 PDF ACL).
    const upstreamOptions = {
      headers: upstreamHeaders,
      redirect: "error",
      signal: controller.signal,
    };
    let fetchRes = await fetch(decodedTargetUrl, upstreamOptions);

    // only legacy upload-type PDFs use the signed Cloudinary fallback
    const pdf =
      /^\/[^/]+\/(image|raw)\/upload\/(?:v\d+\/)?([A-Za-z0-9_/-]+)\.pdf$/i.exec(
        target.pathname,
      );
    if ([401, 403].includes(fetchRes.status) && pdf) {
      const [, resourceType, publicId] = pdf;
      await fetchRes.body?.cancel();
      const signedUrl = cloudinary.utils.private_download_url(
        resourceType === "raw" ? `${publicId}.pdf` : publicId,
        "pdf",
        { resource_type: resourceType, type: "upload" },
      );
      fetchRes = await fetch(signedUrl, upstreamOptions);
    }

    if (!fetchRes.ok) {
      const contentRange = fetchRes.headers.get("content-range");
      await fetchRes.body?.cancel();
      if (fetchRes.status === 416 && contentRange)
        res.setHeader("Content-Range", contentRange);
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
    const inlineRequested = parsedUrl.searchParams.get("inline") === "1";
    const downloadRequested = parsedUrl.searchParams.get("download") === "1";

    // strip CRLF, quotes and backslashes before sanitizing the header filename
    const sanitizedName = fileName
      .replace(/[\r\n]+/g, "")
      .replace(/["\\]/g, "")
      .replace(/[^a-zA-Z0-9._ -]/g, "_")
      .trim()
      .slice(0, 180);
    const safeName = sanitizedName || "attachment";
    const nameLower = safeName.toLowerCase();
    const pathLower = target.pathname.toLowerCase();
    const isPdf =
      contentType.toLowerCase().includes("application/pdf") ||
      nameLower.endsWith(".pdf") ||
      pathLower.endsWith(".pdf");
    const isOffice =
      /\.(docx?|xlsx?|pptx?)$/.test(nameLower) ||
      /\.(docx?|xlsx?|pptx?)$/.test(pathLower);
    const serveInlinePdf = isPdf && inlineRequested && !downloadRequested;
    const asAttachment =
      downloadRequested || isOffice || (isPdf && !inlineRequested);

    res.setHeader(
      "Content-Type",
      serveInlinePdf ? "application/pdf" : contentType,
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    // sandbox is unnecessary for inline PDFs and blocks their rendering
    if (!serveInlinePdf) {
      res.setHeader("Content-Security-Policy", "sandbox");
    }
    res.setHeader(
      "Content-Disposition",
      `${asAttachment ? "attachment" : "inline"}; filename="${safeName}"`,
    );

    const contentLength = fetchRes.headers.get("content-length");
    const contentRange = fetchRes.headers.get("content-range");
    const identity =
      !fetchRes.headers.get("content-encoding") ||
      fetchRes.headers.get("content-encoding") === "identity";
    const length =
      contentLength !== null && identity ? Number(contentLength) : null;
    const canSlice = Number.isSafeInteger(length) && length >= 0;
    if (
      canSlice ||
      fetchRes.status === 206 ||
      fetchRes.headers.get("accept-ranges") === "bytes"
    ) {
      res.setHeader("Accept-Ranges", "bytes");
    }

    // cloudinary can ignore a range on its signed delivery endpoint
    if (rangeHeader && fetchRes.status === 200 && canSlice) {
      const range = resolveByteRange(rangeHeader, length);
      if (range === false) {
        res.setHeader("Content-Range", `bytes */${length}`);
        await fetchRes.body?.cancel();
        res.writeHead(416);
        return res.end();
      }
      if (range && fetchRes.body) {
        res.setHeader(
          "Content-Range",
          `bytes ${range.start}-${range.end}/${length}`,
        );
        res.setHeader("Content-Length", range.end - range.start + 1);
        res.writeHead(206);
        await pipeline(
          Readable.from(sliceByteStream(fetchRes.body, range)),
          res,
        );
        return;
      }
    }

    if (canSlice) res.setHeader("Content-Length", length);
    if (contentRange) res.setHeader("Content-Range", contentRange);
    res.writeHead(fetchRes.status);
    if (!fetchRes.body) return res.end();
    await pipeline(Readable.fromWeb(fetchRes.body), res);
  } catch (error) {
    if (controller.signal.aborted && res.destroyed) return;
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
  } finally {
    res.off("close", onClose);
    controller.abort();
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
          message: "Image must be 12 MB or smaller.",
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
