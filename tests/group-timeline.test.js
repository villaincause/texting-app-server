import assert from "node:assert/strict";
import test from "node:test";
import { fitGroupTimelineMessage } from "../src/utils/group-timeline.js";

const encode = (text) => Buffer.from(text).toString("hex");

test("normal notices keep their complete timeline text", () => {
  const text = "📢 NOTICE: Group meeting";
  assert.deepEqual(fitGroupTimelineMessage(text, encode), { text, encrypted: encode(text) });
});

test("an oversized assignment keeps its prefix and fits the stored message", () => {
  const text = "📝 ASSIGNMENT: Homework\n\n" + "📚".repeat(1500);
  const preview = fitGroupTimelineMessage(text, encode);
  assert.ok(preview.text.startsWith("📝 ASSIGNMENT: Homework"));
  assert.ok(preview.text.endsWith("…"));
  assert.equal(preview.encrypted, encode(preview.text));
  assert.ok(Buffer.byteLength(preview.encrypted) <= 4000);
});
