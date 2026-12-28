import { randomUUID } from "node:crypto";
import Busboy from "busboy";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import cloudinary from "../config/cloudinary.js";
import {
  classifyMedia,
  mediaLimits,
  mediaSizeError,
} from "../utils/mediaPolicy.js";

const activeUsers = new Set();
const uploadTimeoutMs = 120_000;

class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const imageMimeExt = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/avif": "avif",
  "image/tiff": "tif",
  "image/tif": "tif",
};

// ensure uploaded image filenames retain a matching extension when the client leaf omits one
function normalizeUploadFilename(filename, mimeType, kind) {
  const rawName = String(filename || "").trim();
  if (rawName.includes(".")) return rawName;
  if (kind === "image") {
    const cleanMime = String(mimeType || "").toLowerCase().split(";")[0].trim();
    const ext = imageMimeExt[cleanMime] || "jpg";
    return `${rawName || "image"}.${ext}`;
  }
  return rawName || "file";
}

// stage only a bounded file so rejected bytes never reach cloud storage
export async function receiveAttachment(req, path, signal) {
  let parser;
  try {
    parser = Busboy({
      headers: req.headers,
      limits: { files: 1, fields: 0, fileSize: mediaLimits.video + 1 },
    });
  } catch {
    throw new UploadError(400, "Select one file to upload.");
  }

  let received;
  let fileTask;
  let failure;
  const rejectFile = (error) => {
    if (failure) return;
    failure = error;
    queueMicrotask(() => parser.destroy(error));
  };
  parser.once("filesLimit", () => {
    rejectFile(new UploadError(400, "Select one file to upload."));
  });
  parser.once("fieldsLimit", () => {
    rejectFile(new UploadError(400, "Select one file to upload."));
  });
  parser.on("file", (field, file, { filename, mimeType }) => {
    const kind =
      field === "file" ? classifyMedia(filename || "", mimeType) : null;
    if (!kind) {
      rejectFile(new UploadError(415, "This file type is not supported."));
      file.resume();
      return;
    }

    const safeFilename = normalizeUploadFilename(filename, mimeType, kind);
    received = { filename: safeFilename, mimeType, kind, bytes: 0 };
    const sizeCheck = new Transform({
      transform(chunk, encoding, callback) {
        received.bytes += chunk.length;
        if (received.bytes > mediaLimits[kind]) {
          rejectFile(
            new UploadError(413, mediaSizeError(kind, received.bytes)),
          );
        }
        callback(null, failure ? null : chunk);
      },
    });
    fileTask = pipeline(file, sizeCheck, createWriteStream(path), {
      signal,
    }).catch((error) => {
      rejectFile(error);
    });
  });

  // keep the request socket available for a validation response
  const parsed = new Promise((resolve, reject) => {
    parser.once("close", resolve);
    parser.once("error", reject);
  });
  const abort = () => parser.destroy(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  else req.pipe(parser);

  try {
    await parsed;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (failure) throw failure;
    throw new UploadError(400, "Unable to read the selected file.");
  } finally {
    signal.removeEventListener("abort", abort);
    req.unpipe(parser);
    if (!req.destroyed) req.resume();
    await fileTask;
  }
  if (failure) throw failure;
  if (!received) throw new UploadError(400, "Select one file to upload.");
  const sizeError = mediaSizeError(received.kind, received.bytes);
  if (sizeError) throw new UploadError(400, sizeError);
  return received;
}

// discards asset
function discardAsset(asset) {
  return cloudinary.uploader
    .destroy(asset.public_id, { resource_type: asset.resource_type })
    .catch(() => console.warn("Could not remove cancelled upload."));
}

// stores attachment
function storeAttachment(path, file, signal) {
  const resourceType =
    file.kind === "document"
      ? "raw"
      : file.kind === "audio"
        ? "video"
        : file.kind;
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: "texting-app",
        resource_type: resourceType,
        public_id:
          resourceType === "raw"
            ? randomUUID() + "." + file.filename.split(".").pop().toLowerCase()
            : randomUUID(),
        filename_override: file.filename,
        timeout: uploadTimeoutMs,
      },
      (error, result) => {
        if (error) reject(error);
        else if (!result?.secure_url) reject(new Error("Missing upload URL"));
        else if (signal.aborted) {
          void discardAsset(result);
          reject(signal.reason);
        } else resolve(result);
      },
    );
    pipeline(createReadStream(path), stream, { signal }).catch(reject);
  });
}

// writes the upload result to the response
function sendResult(res, status, body) {
  if (res.destroyed) return;
  if (status >= 400) res.setHeader("Connection", "close");
  res.writeHead(status);
  res.end(JSON.stringify(body));
}

// uploads attachment
export async function handleUploadAttachment(req, res) {
  const userId = String(req.user.userId);
  if (activeUsers.has(userId)) {
    req.resume();
    return sendResult(res, 409, {
      message: "Please wait until the current upload is complete.",
    });
  }

  activeUsers.add(userId);
  const disconnected = new AbortController();
  const cancel = () => disconnected.abort();
  res.once("close", cancel);
  const signal = AbortSignal.any([
    disconnected.signal,
    AbortSignal.timeout(uploadTimeoutMs),
  ]);
  let directory;
  let status;
  let body;
  let storedAsset;
  try {
    directory = await mkdtemp(join(tmpdir(), "texting-upload-"));
    const path = join(directory, "file");
    const file = await receiveAttachment(req, path, signal);
    const result = await storeAttachment(path, file, signal);
    storedAsset = result;
    status = 201;
    body = {
      secure_url: result.secure_url,
      public_id: result.public_id,
      resource_type: result.resource_type,
      format: result.format,
      bytes: file.bytes,
      width: result.width,
      height: result.height,
      kind: file.kind,
    };
  } catch (error) {
    if (signal.aborted) {
      status = 408;
      body = { message: "Upload timed out. Please try again." };
    } else if (error instanceof UploadError) {
      status = error.status;
      body = { message: error.message };
    } else {
      console.warn("Attachment upload failed.");
      status = 502;
      body = { message: "Upload failed. Please try again." };
    }
  } finally {
    res.off("close", cancel);
    try {
      if (directory) await rm(directory, { recursive: true });
    } catch {
      console.warn("Could not remove temporary upload files.");
    } finally {
      activeUsers.delete(userId);
    }
  }
  if (res.destroyed && storedAsset) await discardAsset(storedAsset);
  else sendResult(res, status, body);
}
