/**
 * 剧本分区的展示层 — 把服务端解析出的分区转成可渲染的块。
 *
 * 服务端（`apps/server/src/engine/story-zones.ts`）负责"切分 + 容错"，
 * 这里负责"怎么显示"。两层分开是因为：
 *   - 解析规则要有测试钉住（服务端 Node 测试跑得快）
 *   - 展示顺序/图标/折叠这类纯审美的东西改起来频繁，放在前端
 *
 * 关键约束：**内容一个字都不能丢**。服务端已经把标签外的文字收集到 stray 里，
 * 这里必须把它渲染出来 —— 模型偶尔不按格式写，用户不该看到空气。
 */

import type { ZoneSpec } from "../../../packages/domain/src/story-zones";

/**
 * 分区渲染类型 —— **从 domain 派生，不要在这里重列**。
 *
 * 之前这里是手写的 `"yaml" | "markdown" | "list"`，加 `table` 时只改了 domain，
 * 类型就漂了：本地根 tsconfig 不查 mobile，CI 的 `tsc -p apps/mobile` 才炸出来。
 * 派生写法让「新增 kind」只需要改一处。
 */
export type StoryZoneKind = ZoneSpec["kind"];

export type StoryBlock = {
  zone: string;
  label: string;
  kind: StoryZoneKind;
  content: string;
};

export type StoryReply = {
  blocks: StoryBlock[];
  stray: string;
  conformed: boolean;
};

/** 展示顺序：正文永远在最前，行动选项在最后。未知分区夹在中间。 */
const ZONE_ORDER = ["narrative", "scene", "status", "thoughts", "actions"];

/** 每个分区的视觉标识。没列到的用通用图标。 */
const ZONE_ICON: Record<string, string> = {
  narrative: "",
  scene: "🗺",
  status: "📋",
  thoughts: "💭",
  actions: "▶",
};

export function zoneIcon(zone: string): string {
  return ZONE_ICON[zone] ?? "▪";
}

/**
 * 排序：正文在最前，行动固定在最后（它是收尾的"下一步"），
 * 未知分区夹在已知分区与行动之间，按原出现顺序。
 * 用索引对而不是 sort 比较函数，避免不稳定排序打乱同名分区。
 */
export function orderBlocks(blocks: StoryBlock[]): StoryBlock[] {
  // actions 单独给最高名次；其余已知分区按 ZONE_ORDER；未知排在已知之后
  const rank = (zone: string) => {
    if (zone === "actions") return ZONE_ORDER.length + 1;
    const i = ZONE_ORDER.indexOf(zone);
    return i === -1 ? ZONE_ORDER.length : i;
  };
  return blocks
    .map((b, i) => ({ b, i }))
    .sort((x, y) => rank(x.b.zone) - rank(y.b.zone) || x.i - y.i)
    .map((x) => x.b);
}

/** 状态区是「键: 值」逐行，切成对，给前端画成表。容忍空行、缺冒号的行。 */
export type StatusRow = { key: string; value: string };

export function parseStatusRows(content: string): StatusRow[] {
  const rows: StatusRow[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([^:：]{1,24})[:：]\s*(.*)$/);
    if (m) {
      const key = m[1].trim();
      const value = m[2].trim();
      if (key) rows.push({ key, value });
      continue;
    }
    // 没有冒号但有内容：当成一个没有键的条目（比如一个孤立的数值），不要丢
    rows.push({ key: "", value: line });
  }
  return rows;
}

/** 行动区是每行一条；去掉可能出现的行首符号（模型偶尔会加 `-` 或 `1.`）。 */
export function parseActionItems(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, "").trim())
    .filter(Boolean);
}

/**
 * 决定这一轮怎么渲染。返回 null 表示「按普通 markdown 渲染整段」。
 *
 * 判据（顺序有意义）：
 *   1. 没解析出已知分区 → 普通渲染（模型没按契约走）
 *   2. 所有分区都空 → 普通渲染（免得显示一排空壳）
 *   3. 有 stray 且有正文 → 照常分区渲染，stray 由调用方追加在末尾
 */
export function storyRenderPlan(reply: StoryReply): StoryBlock[] | null {
  if (!reply.conformed) return null;
  const filled = reply.blocks.filter((b) => b.content.trim().length > 0);
  if (!filled.length) return null;
  return orderBlocks(filled);
}

/**
 * 拿不到分区清单时的兜底：把整段原始文本交给普通渲染。
 * 前端可能比服务端旧（服务端已开剧本模式、前端不认识分区），这时不能显示标签。
 */
export function looksLikeZoneText(text: string): boolean {
  return /<(?:narrative|scene|status|thoughts|actions)\b/i.test(text);
}

/**
 * 剥掉分区标签，只留文字 —— 给"不认识分区"的旧前端兜底用。
 * 保留内文、保留标签之间的换行，避免把几段粘成一行。
 */
export function stripZoneTags(text: string): string {
  return text
    .replace(/<\/?([A-Za-z][\w-]*)(?:\s[^>]*)?>/g, (whole, tag: string) =>
      ZONE_ORDER.includes(tag.toLowerCase()) ? "\n" : whole,
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
