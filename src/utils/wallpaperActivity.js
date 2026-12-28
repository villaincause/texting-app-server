import { decryptText, encryptText, isEncrypted } from "./encryption.js";

export const WALLPAPER_CHANGE_TYPE = "WALLPAPER_CHANGE";
export const SYSTEM_ACTIVITY_TYPE = "SYSTEM_ACTIVITY";

// Keep the existing Oracle TEXT type and identify server-created notices at read time.
const noticePrefix = "wallpaper-change:v1:";
const groupActivityPrefix = "group-activity:v1:";
const mentionPrefix = "group-mentions:v1:";
const presetNames = new Map([
  ["#0F172A", "Midnight"],
  ["#12101C", "Deep Violet"],
  ["#0F241D", "Dark Pine"],
  ["#EFEAE2", "Classic Sand"],
  ["#E8EEF5", "Soft Mist"],
]);

// normalizes wallpaper
export function normalizeWallpaper(wallpaper) {
  if (wallpaper?.type === "default") return { type: "default" };

  if (
    wallpaper?.type === "color" &&
    typeof wallpaper.color === "string" &&
    /^#[0-9a-f]{6}$/i.test(wallpaper.color)
  ) {
    const color = wallpaper.color.toUpperCase();
    return {
      type: "color",
      color,
      label: presetNames.get(color) || "Custom Color",
    };
  }

  if (wallpaper?.type === "image" && typeof wallpaper.uri === "string") {
    try {
      const url = new URL(wallpaper.uri);
      if (
        ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password
      ) {
        return { type: "image", uri: url.href };
      }
    } catch {
      return null;
    }
  }

  return null;
}

// reads stored wallpaper
export function readStoredWallpaper(value) {
  if (!value) return { type: "default" };
  if (value.startsWith("#"))
    return normalizeWallpaper({ type: "color", color: value });
  if (value.startsWith("http"))
    return normalizeWallpaper({ type: "image", uri: value });
  try {
    return normalizeWallpaper(JSON.parse(value));
  } catch {
    return null;
  }
}

// formats wallpaper notice
export function formatWallpaperNotice(name, wallpaper) {
  if (wallpaper.type === "default")
    return `${name} reset the wallpaper to Default Pattern.`;
  const label = wallpaper.type === "image" ? "a custom photo" : wallpaper.label;
  return `${name} changed the wallpaper to ${label}.`;
}

// encodes wallpaper notice
export function encodeWallpaperNotice(text) {
  return noticePrefix + encryptText(text);
}

// detects a message that records a wallpaper change
export function isWallpaperNotice(value) {
  return typeof value === "string" && value.startsWith(noticePrefix);
}

// encodes group activity notice
export function encodeGroupActivity(text) {
  return groupActivityPrefix + encryptText(text);
}

// detects a group activity notice
export function isGroupActivity(value) {
  return typeof value === "string" && value.startsWith(groupActivityPrefix);
}

// detects any server-generated system notice
export function isSystemNotice(value) {
  return isWallpaperNotice(value) || isGroupActivity(value);
}

// returns the decoded API message type for stored system notices
export function getNoticeMessageType(value) {
  if (isWallpaperNotice(value)) return WALLPAPER_CHANGE_TYPE;
  if (isGroupActivity(value)) return SYSTEM_ACTIVITY_TYPE;
  return null;
}

// store mention spans with the encrypted text so roster changes cannot restyle history
export function encodeMentionedMessage(text, ranges) {
  return mentionPrefix + encryptText(JSON.stringify({ text, ranges }));
}

// decodes chat message
export function decodeChatMessage(value) {
  if (typeof value === "string" && value.startsWith(mentionPrefix)) {
    const encrypted = value.slice(mentionPrefix.length);
    if (isEncrypted(encrypted)) {
      try {
        return JSON.parse(decryptText(encrypted));
      } catch {
        return { text: "[Encrypted content unavailable]", ranges: [] };
      }
    }
  }
  const raw = isWallpaperNotice(value)
    ? value.slice(noticePrefix.length)
    : isGroupActivity(value)
      ? value.slice(groupActivityPrefix.length)
      : value;
  return {
    text: decryptText(raw),
    ranges: [],
  };
}

// decodes chat message text
export function decodeChatMessageText(value) {
  return decodeChatMessage(value).text;
}
