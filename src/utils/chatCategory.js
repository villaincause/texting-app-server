// maps chat categories to their matching chat types
export function matchesChatCategory(chat, category) {
  switch (category) {
    case "unread":
      return Number(chat.UNREAD_COUNT) > 0;
    case "groups":
      return chat.CHAT_TYPE === "GROUP";
    default:
      return true;
  }
}
