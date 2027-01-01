export const REACTION_OPTIONS = [
  { key: "love", emoji: "❤️", label: "Love" },
  { key: "haha", emoji: "😂", label: "Haha" },
  { key: "wow", emoji: "😮", label: "Wow" },
  { key: "sad", emoji: "😢", label: "Sad" },
  { key: "angry", emoji: "😡", label: "Angry" },
  { key: "thumbs_up", emoji: "👍", label: "Thumbs Up" },
];

const stripVariation = (value) => String(value || "").replace(/\uFE0F/g, "");

// accepts only the shared set and returns the canonical emoji
export function normalizeReaction(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  const match = REACTION_OPTIONS.find(
    (option) =>
      option.emoji === raw ||
      stripVariation(option.emoji) === stripVariation(raw),
  );
  return match ? match.emoji : null;
}

// builds grouped summaries and per-user details from reaction rows
export function groupReactionRows(rows = []) {
  const details = rows.map((row) => ({
    userId: Number(row.USER_ID),
    username: row.USERNAME || null,
    fullName: row.FULL_NAME || null,
    profilePicture: row.PROFILE_PICTURE || null,
    emoji: row.REACTION,
    createdAt: row.CREATED_AT || null,
  }));
  const groups = new Map();
  details.forEach((detail) => {
    if (!detail.emoji) return;
    if (!groups.has(detail.emoji)) {
      groups.set(detail.emoji, {
        emoji: detail.emoji,
        count: 0,
        userIds: [],
      });
    }
    const group = groups.get(detail.emoji);
    group.count += 1;
    group.userIds.push(detail.userId);
  });
  return { reactions: Array.from(groups.values()), details };
}
