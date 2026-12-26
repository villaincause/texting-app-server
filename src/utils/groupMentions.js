const adminAlias = "admin";

// finds group mentions
export function findGroupMentions(text, members, senderId) {
  const ranges = [];
  const recipientIds = new Set();
  if (members.length === 0) return { ranges, recipientIds };

  const usernames = new Map();
  const names = new Map();
  const admins = [];
  for (const { USER_ID, USERNAME, FULL_NAME, ROLE } of members) {
    if (USERNAME) usernames.set(USERNAME.toLowerCase(), USER_ID);
    const name = FULL_NAME?.trim().toLowerCase();
    if (name) names.set(name, names.has(name) ? null : USER_ID);
    if (ROLE === "OWNER" || ROLE === "ADMIN") admins.push(USER_ID);
  }

  // reserve the role tag before considering longer names that start with it
  const aliases = new Map();
  for (const [name, id] of names) aliases.set(name, id == null ? [] : [id]);
  for (const [username, id] of usernames) aliases.set(username, [id]);
  aliases.set(adminAlias, admins);
  const individualAliases = [...aliases.keys()]
    .filter((alias) => alias !== adminAlias)
    .sort((a, b) => b.length - a.length);
  const alternatives = [adminAlias, ...individualAliases]
    .map((alias) => alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const pattern = new RegExp(
    `(^|[\\s([{"'“‘,;!?])@(${alternatives})(?![\\p{L}\\p{M}\\p{N}_@])`,
    "giu",
  );

  for (const match of text.matchAll(pattern)) {
    const alias = match[2].toLowerCase();
    const ids = (aliases.get(alias) || []).filter(
      (id) => Number(id) !== Number(senderId),
    );
    if (!ids.length) continue;

    // keep the user id stable if the mentioned account changes its name
    const target = alias === adminAlias ? adminAlias : Number(ids[0]);
    ranges.push([
      match.index + match[1].length,
      match.index + match[0].length,
      target,
    ]);
    ids.forEach((id) => recipientIds.add(Number(id)));
  }
  return { ranges, recipientIds };
}
