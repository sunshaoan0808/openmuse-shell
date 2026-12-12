import assert from "node:assert/strict";
import { test } from "node:test";
import { chatInstructions } from "../apps/server/src/engine/chat-prompt.ts";

test("时间戳在系统提示词末尾（前缀稳定，缓存才命中）", () => {
  const text = chatInstructions();
  const at = text.indexOf("Current UTC date and time:");
  assert.ok(at > text.length - 300, `时间戳应靠近末尾，实际位置 ${at}/${text.length}`);
});
