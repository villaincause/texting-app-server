// validates the requested byte range for a media response
export function resolveByteRange(header, length) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  if (!length) return false;

  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix > 0
      ? { start: Math.max(0, length - suffix), end: length - 1 }
      : false;
  }

  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), length - 1) : length - 1;
  return start <= end ? { start, end } : false;
}

// reading only the requested bytes keeps memory independent of the asset size
export async function* sliceByteStream(body, { start, end }) {
  let offset = 0;
  for await (const chunk of body) {
    const nextOffset = offset + chunk.length;
    if (nextOffset > start) {
      yield chunk.subarray(Math.max(0, start - offset), end - offset + 1);
    }
    if (nextOffset > end) return;
    offset = nextOffset;
  }
  throw new Error("Upstream media ended before the requested range.");
}
