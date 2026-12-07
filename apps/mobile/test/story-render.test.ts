import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type StoryBlock,
  looksLikeZoneText,
  orderBlocks,
  parseActionItems,
  parseStatusRows,
  storyRenderPlan,
  stripZoneTags,
  zoneIcon,
} from "../src/story-render.ts";
import { parseStoryReply } from "../../../packages/domain/src/story-zones.ts";

const blk = (zone: string, content = "x"): StoryBlock => ({
  zone,
  label: zone,
  kind: "markdown",
  content,
});

test("orderBlocks 正文在前、行动在后，未知分区夹中间", () => {
  const out = orderBlocks([blk("actions"), blk("music"), blk("narrative"), blk("status")]);
  assert.deepEqual(
    out.map((b) => b.zone),
    ["narrative", "status", "music", "actions"],
  );
});

test("orderBlocks 同名分区保持原相对顺序（稳定）", () => {
  const a = { ...blk("narrative"), content: "一" };
  const b = { ...blk("narrative"), content: "二" };
  const out = orderBlocks([a, b]);
  assert.deepEqual(
    out.map((x) => x.content),
    ["一", "二"],
  );
});

test("parseStatusRows 切键值，容忍中文冒号", () => {
  const rows = parseStatusRows("地点: 茶馆\n时间：雨夜\n\n好感度: 55");
  assert.deepEqual(rows, [
    { key: "地点", value: "茶馆" },
    { key: "时间", value: "雨夜" },
    { key: "好感度", value: "55" },
  ]);
});

test("parseStatusRows 没有冒号的行不丢", () => {
  const rows = parseStatusRows("地点: 茶馆\n孤零零一行");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], { key: "", value: "孤零零一行" });
});

test("parseStatusRows 空内容返回空数组", () => {
  assert.deepEqual(parseStatusRows(""), []);
  assert.deepEqual(parseStatusRows("   \n\n  "), []);
});

test("parseActionItems 去掉行首符号", () => {
  const items = parseActionItems("- 坐下\n* 道谢\n1. 说明来意\n2) 问杯子\n• 沉默");
  assert.deepEqual(items, ["坐下", "道谢", "说明来意", "问杯子", "沉默"]);
});

test("parseActionItems 保留没有符号的行", () => {
  assert.deepEqual(parseActionItems("直接走过去\n\n  \n离开"), ["直接走过去", "离开"]);
});

test("storyRenderPlan 没按契约走 → null（回落普通渲染）", () => {
  assert.equal(storyRenderPlan({ blocks: [], stray: "普通回复", conformed: false }), null);
});

test("storyRenderPlan 分区全空 → null", () => {
  const r = storyRenderPlan({ blocks: [blk("narrative", "  ")], stray: "", conformed: true });
  assert.equal(r, null);
});

test("storyRenderPlan 有内容 → 过滤空块并排序", () => {
  const plan = storyRenderPlan({
    blocks: [blk("actions", "走"), blk("status", "  "), blk("narrative", "正文")],
    stray: "",
    conformed: true,
  });
  assert.ok(plan);
  assert.deepEqual(
    plan?.map((b) => b.zone),
    ["narrative", "actions"],
  );
});

test("looksLikeZoneText 认得标签，不误判普通文本", () => {
  assert.equal(looksLikeZoneText("<narrative>x</narrative>"), true);
  assert.equal(looksLikeZoneText("前言 <status>a: b</status>"), true);
  assert.equal(looksLikeZoneText("就是普通的一句话，没有任何标签"), false);
  // HTML 的其它标签不该被当成分区
  assert.equal(looksLikeZoneText("<div>x</div>"), false);
});

test("stripZoneTags 保留内文与分段", () => {
  const out = stripZoneTags("<narrative>第一段</narrative><status>地点: 茶馆</status>");
  assert.ok(out.includes("第一段"));
  assert.ok(out.includes("地点: 茶馆"));
  assert.ok(!out.includes("<narrative>"));
  assert.ok(!out.includes("<status>"));
});

test("stripZoneTags 不动非分区的 HTML 标签", () => {
  const out = stripZoneTags("<narrative><b>粗</b>体</narrative>");
  assert.ok(out.includes("<b>粗</b>"));
  assert.ok(!out.includes("<narrative>"));
});

test("zoneIcon 已知给图标，未知给通用", () => {
  assert.equal(zoneIcon("status"), "📋");
  assert.equal(zoneIcon("thoughts"), "💭");
  assert.equal(zoneIcon("whatever"), "▪");
});

// ── 能力协商的另一半：收到未声明的分区也不能吞内容 ──────────────────
// 服务端已经会按客户端上报的能力过滤，但版本错配仍可能出现
// （旧 App 连到新服务端、或客户端缓存了旧的能力表）。这时宁可显示成
// 带标签的普通段落，也不能白屏或丢字。

test("服务端下发了客户端不认识的分区：内容保留，不吞不崩", () => {
  const zones = [
    { zone: "narrative", label: "正文", kind: "markdown" as const },
    { zone: "inventory", label: "行囊", kind: "list" as const },
    { zone: "actions", label: "可选行动", kind: "list" as const },
  ];
  const text = [
    "<narrative>你推门进去。</narrative>",
    "<inventory>",
    "半块干粮",
    "一把铜钥匙",
    "</inventory>",
    "<actions>",
    "找个位子坐下。",
    "</actions>",
  ].join("\n");

  const parsed = parseStoryReply(text, zones);
  const byZone = Object.fromEntries(parsed.blocks.map((b) => [b.zone, b.content]));
  assert.match(byZone.narrative ?? "", /推门进去/);
  // 未声明的分区必须原样保留内容
  assert.match(byZone.inventory ?? "", /半块干粮/);
  assert.match(byZone.inventory ?? "", /铜钥匙/);
  assert.equal(parsed.stray.trim(), "", "不该有内容掉进 stray");
});

test("整个分区都不认识时，仍然把字交出来（不返回空）", () => {
  const zones = [{ zone: "narrative", label: "正文", kind: "markdown" as const }];
  const text = "<chapter>第二章 雨夜</chapter>\n<narrative>你醒了。</narrative>";
  const parsed = parseStoryReply(text, zones);
  // 认识的那个照常解析
  assert.match(parsed.blocks.find((b) => b.zone === "narrative")?.content ?? "", /你醒了/);
  // 不认识的那个不能凭空消失：要么进 blocks，要么进 stray
  const everything = JSON.stringify(parsed);
  assert.match(everything, /第二章 雨夜/, "未声明分区的内容必须还在结果里");
});
