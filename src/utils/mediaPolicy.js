const MiB = 1024 * 1024;

const formats = {
  image: [
    "jpg",
    "jpeg",
    "png",
    "webp",
    "gif",
    "heic",
    "heif",
    "bmp",
    "avif",
    "tif",
    "tiff",
  ],
  video: [
    "mp4",
    "mov",
    "webm",
    "m4v",
    "3gp",
    "mkv",
    "avi",
    "mpeg",
    "mpg",
    "wmv",
  ],
  audio: [
    "m4a",
    "mp4",
    "aac",
    "mp3",
    "ogg",
    "oga",
    "opus",
    "wav",
    "webm",
    "caf",
    "amr",
    "flac",
    "3gp",
  ],
  document: [
    "pdf",
    "txt",
    "csv",
    "rtf",
    "doc",
    "docx",
    "xls",
    "xlsx",
    "ppt",
    "pptx",
    "odt",
    "ods",
    "odp",
    "zip",
    "rar",
    "7z",
    "gz",
    "tar",
    "json",
    "md",
    "epub",
  ],
};

export const mediaLimits = {
  image: 12 * MiB,
  video: 25 * MiB,
  audio: 12 * MiB,
  document: 12 * MiB,
};

const safeImageSubtypes = new Set([
  "jpeg",
  "jpg",
  "png",
  "webp",
  "gif",
  "heic",
  "heif",
  "bmp",
  "avif",
  "tiff",
  "tif",
]);

// classifies media
export function classifyMedia(fileName, mimeType) {
  const rawName = String(fileName || "").trim();
  const hasExtension = rawName.includes(".");
  const extension = hasExtension
    ? rawName.toLowerCase().split(".").pop().trim()
    : "";
  const mime = String(mimeType || "").toLowerCase().split(";")[0].trim();
  const [family, subtype = ""] = mime.split("/");
  if (["image", "video", "audio"].includes(family)) {
    if (extension && formats[family].includes(extension)) return family;
    // allow valid image/* mime when picker/uri leaf lacks a filename extension
    if (family === "image" && !extension && safeImageSubtypes.has(subtype)) {
      return "image";
    }
    return null;
  }
  if (!mime || mime === "application/octet-stream") {
    return (
      (extension &&
        Object.keys(formats).find((kind) =>
          formats[kind].includes(extension),
        )) ||
      null
    );
  }
  return formats.document.includes(extension) &&
    /^(application|text)\//.test(mime)
    ? "document"
    : null;
}

// builds the error for a file that exceeds its size limit
export function mediaSizeError(kind, size) {
  const label = kind[0].toUpperCase() + kind.slice(1);
  if (!Number.isSafeInteger(size) || size <= 0)
    return "The selected file is empty or unreadable.";
  if (size > mediaLimits[kind])
    return `${label} size cannot exceed ${mediaLimits[kind] / MiB} MB.`;
  return null;
}
