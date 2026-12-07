/**
 * P3 分区扩展：加一种新分区，旧客户端不受影响。
 *
 * 这组测试守的不是「table 好不好看」，而是**扩展路径**：
 *   1. 默认不启用 → 行为与加 P3 之前一字不差
 *   2. 服务端开了 + 客户端能渲染 → 才下发
 *   3. 服务端开了 + 客户端不能渲染 → 不下发（旧 App 不会收到它看不懂的 table）
 *   4. 名字写错 → 报错，不静默忽略
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_STORY_ZONES,
  OPTIONAL_STORY_ZONES,
  OPTIONAL_STORY_ZONE_NAMES,
  parseTableRows,
  zoneInstructions,
  zonesForNames,
} from "../packages/domain/src/story-zones.ts";
import { optionalZones } from "../apps/server/src/config.ts";

const stats = OPTIONAL_STORY_ZONES.find((z) => z.zone === "stats")!;

test("默认不启用：不传可选分区时，行为与加 P3 之前一致", () => {
  // 旧客户端不报能力 → 只给默认四分区
  assert.deepEqual(
    zonesForNames(undefined).map((z) => z.zone),
    DEFAULT_STORY_ZONES.map((z) => z.zone),
  );
  // 即便服务端开了，旧客户端也不该收到
  assert.deepEqual(
    zonesForNames(undefined, [stats]).map((z) => z.zone),
    DEFAULT_STORY_ZONES.map((z) => z.zone),
  );
});

test("服务端开了 + 客户端能渲染 → 才下发新分区", () => {
  const names = ["narrative", "stats", "actions"];
  // 客户端没声明 stats → 不下发（即使服务端开了）
  const withoutCap = zonesForNames(["narrative", "actions"], [stats]).map((z) => z.zone);
  assert.deepEqual(withoutCap, ["narrative", "actions"]);

  // 客户端声明了 + 服务端开了 → 下发。
  // 顺序是「默认分区在前、可选分区在后」—— 这只影响提示词里列举的先后，
  // 客户端实际显示顺序由它自己的 ZONE_ORDER 决定，与这里无关。
  const withBoth = zonesForNames(names, [stats]).map((z) => z.zone);
  assert.deepEqual(withBoth, ["narrative", "actions", "stats"]);

  // 客户端声明了但服务端没开 → 不下发
  const withoutServer = zonesForNames(names, []).map((z) => z.zone);
  assert.deepEqual(withoutServer, ["narrative", "actions"]);
});

test("下发新分区时，指令里带上 table 的写法要求", () => {
  const text = zoneInstructions(zonesForNames(["narrative", "stats"], [stats]));
  assert.match(text, /<stats>/, "必须给 stats 写指令");
  assert.match(text, /\| 名称 \| 数值 \|/, "必须告诉模型表格怎么写");
  assert.match(text, /<narrative>/, "默认分区不能因为加了新的就丢");
});

test("STORY_OPTIONAL_ZONES 的名单能被接口白名单读到", () => {
  assert.deepEqual([...OPTIONAL_STORY_ZONE_NAMES], ["stats"]);
  // 注册表里的分区必须自带 label 与 kind，否则渲染器无从下手
  for (const z of OPTIONAL_STORY_ZONES) {
    assert.ok(z.label.trim(), `${z.zone} 缺 label`);
    assert.ok(["yaml", "markdown", "list", "table"].includes(z.kind), `${z.zone} kind 非法`);
  }
});

test("parseTableRows：容掉 Markdown 表头分隔线、首尾竖线、空行", () => {
  const content = [
    "| 项目 | 数值 |",
    "|---|---|",
    "",
    "好感度 | 62",
    "| 体力 | 80 |",
  ].join("\n");
  assert.deepEqual(parseTableRows(content), [
    ["项目", "数值"],
    ["好感度", "62"],
    ["体力", "80"],
  ]);
});

test("parseTableRows：解析不出东西时返回空，让调用方整块不显示", () => {
  assert.deepEqual(parseTableRows(""), []);
  assert.deepEqual(parseTableRows("   \n\n  "), []);
  assert.deepEqual(parseTableRows("| --- | --- |"), []);
});

test("parseTableRows：三列以上原样给出，由渲染层决定怎么摆", () => {
  assert.deepEqual(parseTableRows("| 阵营 | 兵力 | 忠诚 |"), [["阵营", "兵力", "忠诚"]]);
});

test("STORY_OPTIONAL_ZONES 默认空 → 不加任何分区", () => {
  assert.deepEqual(optionalZones(undefined), []);
  assert.deepEqual(optionalZones(""), []);
  assert.deepEqual(optionalZones("  ,  "), []);
});

test("STORY_OPTIONAL_ZONES 写错名字直接报错，不静默忽略", () => {
  assert.throws(() => optionalZones("stats,teleport"), /teleport/);
  assert.deepEqual(optionalZones("stats"), ["stats"]);
  // 重复名字去重
  assert.deepEqual(optionalZones("stats,stats"), ["stats"]);
});
