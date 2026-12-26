// shortens text to fit a group timeline entry
export function fitGroupTimelineMessage(message, encode) {
  let text = message;
  let encrypted = encode(text);
  if (Buffer.byteLength(encrypted) <= 4000) return { text, encrypted };

  // preserve the title and prefix while the full text stays in the source post
  const characters = Array.from(message);
  let length = characters.length;
  do {
    length = Math.floor(length / 2);
    text = characters.slice(0, length).join("") + "…";
    encrypted = encode(text);
  } while (length > 0 && Buffer.byteLength(encrypted) > 4000);

  return { text, encrypted };
}
