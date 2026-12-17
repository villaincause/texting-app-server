import { decryptText, encryptText } from "./encryption.js";

export const WALLPAPER_CHANGE_TYPE = "WALLPAPER_CHANGE";

// Keep the existing Oracle TEXT type and identify server-created notices at read time.
const noticePrefix = "wallpaper-change:v1:";
const presetNames = new Map([
  ["#0F172A", "Midnight"],
  ["#12101C", "Deep Violet"],
  ["#0F241D", "Dark Pine"],
  ["#EFEAE2", "Classic Sand"],
  ["#E8EEF5", "Soft Mist"],
]);

export function normalizeWallpaper(wallpaper) {
  if (wallpaper?.type === "default") return { type: "default" };

  if (wallpaper?.type === "color" && typeof wallpaper.color === "string" && /^#[0-9a-f]{6}$/i.test(wallpaper.color)) {
    const color = wallpaper.color.toUpperCase();
    return { type: "color", color, label: presetNames.get(color) || "Custom Color" };
  }

  if (wallpaper?.type === "image" && typeof wallpaper.uri === "string") {
    try {
      const url = new URL(wallpaper.uri);
      if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) {
        return { type: "image", uri: url.href };
      }
    } catch {
      return null;
    }
  }

  return null;
}

export function readStoredWallpaper(value) {
  if (!value) return { type: "default" };
  if (value.startsWith("#")) return normalizeWallpaper({ type: "color", color: value });
  if (value.startsWith("http")) return normalizeWallpaper({ type: "image", uri: value });
  try {
    return normalizeWallpaper(JSON.parse(value));
  } catch {
    return null;
  }
}

export function formatWallpaperNotice(name, wallpaper) {
  if (wallpaper.type === "default") return `${name} reset the wallpaper to Default Pattern.`;
  const label = wallpaper.type === "image" ? "a custom photo" : wallpaper.label;
  return `${name} changed the wallpaper to ${label}.`;
}

export function encodeWallpaperNotice(text) {
  return noticePrefix + encryptText(text);
}

export function isWallpaperNotice(value) {
  return typeof value === "string" && value.startsWith(noticePrefix);
}

export function decodeChatMessageText(value) {
  return decryptText(isWallpaperNotice(value) ? value.slice(noticePrefix.length) : value);
}
