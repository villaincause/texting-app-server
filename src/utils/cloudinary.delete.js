import { v2 as cloudinary } from "cloudinary";

if (process.env.CLOUDINARY_CLOUD_NAME) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

// parses cloudinary asset
export function parseCloudinaryAsset(rawUrl) {
  if (!rawUrl) return null;

  let cleanUrl = String(rawUrl).trim();
  const proxyMatch = cleanUrl.match(/[?&]url=([^&]+)/i);
  if (proxyMatch?.[1]) {
    try {
      cleanUrl = decodeURIComponent(proxyMatch[1]);
    } catch {
      cleanUrl = proxyMatch[1];
    }
  }

  const match = cleanUrl.match(
    /res\.cloudinary\.com\/[^/]+\/(image|video|raw)\/upload\/(.+)$/i,
  );
  if (!match) return null;

  const resourceType = match[1].toLowerCase();
  const afterUpload = match[2].split("?")[0];
  const segments = afterUpload.split("/").filter(Boolean);

  // Drop Cloudinary transformation segments and version segment (e.g. v1797190542)
  const versionIndex = segments.findIndex((seg) => /^v\d+$/.test(seg));
  const publicSegments =
    versionIndex >= 0 ? segments.slice(versionIndex + 1) : segments;

  const pathWithExt = publicSegments.join("/");
  if (!pathWithExt) return null;

  // Cloudinary keeps file extensions on 'raw' assets, but strips them on 'image' and 'video'
  const publicId =
    resourceType === "raw" ? pathWithExt : pathWithExt.replace(/\.[^./]+$/, "");

  return { publicId, resourceType };
}

// deletes cloudinary assets
export async function destroyCloudinaryAssets(urls = []) {
  const uniqueAssets = new Map();

  for (const rawUrl of urls) {
    const parsed = parseCloudinaryAsset(rawUrl);
    if (parsed) {
      uniqueAssets.set(`${parsed.resourceType}:${parsed.publicId}`, parsed);
    }
  }

  const tasks = Array.from(uniqueAssets.values()).map(
    ({ publicId, resourceType }) =>
      cloudinary.uploader
        .destroy(publicId, { resource_type: resourceType, invalidate: true })
        .catch((err) => {
          console.error(
            `[Cloudinary] Failed to destroy ${resourceType}:${publicId}:`,
            err.message,
          );
          return null;
        }),
  );

  return Promise.all(tasks);
}
