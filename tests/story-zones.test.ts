import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_STORY_ZONES,
  type ZoneSpec,
  parseStoryReply,
  shouldRenderZones,
  zoneInstructions,
} from "../packages/domain/src/story-zones.ts";

test("zoneInstructions 列出每个分区，并声明标签之外不许写字", () => {
  const text = zoneInstructions();
  for (const z of DEFAULT_STORY_ZONES) {
    assert.ok(text.includes(`<${z.zone}>`), `缺少 ${z.zone} 的说明`);
    assert.ok(text.includes(z.label), `缺少 ${z.label}`);
  }
  assert.ok(text.includes("标签之外不要写任何字"));
});

test("zoneInstructions 空清单返回空串（未接入时行为不变）", () => {
  assert.equal(zoneInstructions([]), "");
  assert.equal(zoneInstructions([{ zone: "x", label: "x", kind: "markdown", enabled: false }]), "");
});

test("zoneInstructions 跳过标签名非法的分区", () => {
  const zones: ZoneSpec[] = [
    { zone: "bad name", label: "坏", kind: "markdown" },
    { zone: "9starts", label: "数字开头", kind: "markdown" },
    { zone: "ok-one", label: "好", kind: "markdown" },
  ];
  const text = zoneInstructions(zones);
  assert.ok(!text.includes("bad name"));
  assert.ok(!text.includes("9starts"));
  assert.ok(text.includes("<ok-one>"));
});

test("parseStoryReply 切出四个分区", () => {
  const reply = `<narrative>
你推门进去，铜铃响了一声。
</narrative>
<status>
地点: 旧茶馆
时间: 雨夜
</status>
<thoughts>
他不该来的。
</thoughts>
<actions>
问她为何不让回头
端起冷茶喝一口
</actions>`;
  const p = parseStoryReply(reply);
  assert.equal(p.blocks.length, 4);
  assert.deepEqual(
    p.blocks.map((b) => b.zone),
    ["narrative", "status", "thoughts", "actions"],
  );
  assert.equal(p.blocks[0].content, "你推门进去，铜铃响了一声。");
  assert.equal(p.blocks[1].kind, "yaml");
  assert.equal(p.blocks[3].kind, "list");
  assert.equal(p.conformed, true);
  assert.equal(p.stray, "");
  assert.equal(shouldRenderZones(p), true);
});

test("parseStoryReply 标签外的文字进 stray，不丢", () => {
  const p = parseStoryReply("先说一句废话。\n<narrative>正文</narrative>\n最后还有一句。");
  assert.equal(p.blocks.length, 1);
  assert.equal(p.blocks[0].content, "正文");
  assert.ok(p.stray.includes("先说一句废话"));
  assert.ok(p.stray.includes("最后还有一句"));
});

test("parseStoryReply 只开不闭的标签当普通文字", () => {
  const p = parseStoryReply("<narrative>没闭合的正文");
  assert.equal(p.blocks.length, 0);
  assert.equal(p.conformed, false);
  assert.ok(p.stray.includes("没闭合的正文"));
  // 没按契约走时不该渲染成分区
  assert.equal(shouldRenderZones(p), false);
});

test("parseStoryReply 未知标签保留为 markdown 块", () => {
  const p = parseStoryReply("<narrative>正文</narrative><music>背景音</music>");
  assert.equal(p.blocks.length, 2);
  assert.equal(p.blocks[1].zone, "music");
  assert.equal(p.blocks[1].kind, "markdown");
});

test("parseStoryReply 整段没有标签 → conformed=false", () => {
  const p = parseStoryReply("就是一句普通回复，没有任何分区。");
  assert.equal(p.blocks.length, 0);
  assert.equal(p.conformed, false);
  assert.equal(shouldRenderZones(p), false);
  assert.ok(p.stray.startsWith("就是一句普通回复"));
});

test("parseStoryReply 同名分区出现两次都保留（按出现顺序）", () => {
  const p = parseStoryReply("<narrative>一</narrative><narrative>二</narrative>");
  assert.equal(p.blocks.length, 2);
  assert.deepEqual(
    p.blocks.map((b) => b.content),
    ["一", "二"],
  );
});

test("parseStoryReply 带属性的标签也能认", () => {
  const p = parseStoryReply('<narrative lang="zh">正文</narrative>');
  assert.equal(p.blocks.length, 1);
  assert.equal(p.blocks[0].zone, "narrative");
  assert.equal(p.blocks[0].content, "正文");
});

test("parseStoryReply 空分区 → shouldRenderZones=false", () => {
  const p = parseStoryReply("<narrative></narrative>");
  assert.equal(p.blocks.length, 1);
  assert.equal(p.blocks[0].content, "");
  assert.equal(p.conformed, true);
  assert.equal(shouldRenderZones(p), false);
});

test("parseStoryReply 容忍非字符串输入", () => {
  const p = parseStoryReply(undefined as unknown as string);
  assert.equal(p.blocks.length, 0);
  assert.equal(p.stray, "");
});

test("自定义分区清单只认清单里的 zone 为已知", () => {
  const zones: ZoneSpec[] = [{ zone: "body", label: "正文", kind: "markdown" }];
  const p = parseStoryReply("<body>内容</body><status>别的</status>", zones);
  assert.equal(p.blocks.length, 2);
  assert.equal(p.conformed, true);
  // status 不在清单里 → 当未知标签，但仍保留
  assert.equal(p.blocks[1].kind, "markdown");
});
