/**
 * 剧本分区契约 —— 让角色扮演输出有结构，而不是一大段散文。
 *
 * 灵感来自互动小说平台（dianziji 的卡）的做法：**要求模型把回复放进固定分区标签里**，
 * 前端再按 zone 渲染成不同 UI 块（正文 / 状态栏 / 隐藏心声 / 行动选项）。
 * 没有这层契约，输出就只是普通对话，加多少记忆都不像剧本。
 *
 * 设计取舍：
 *
 * 1. **默认关闭**。OpenMuse 的核心是 agent（调工具、写文件、跑命令）。分区标签会跟
 *    工具调用打架（模型可能把 delegate_task 塞进 <narrative>），所以只在剧本模式开。
 * 2. **纯函数 + 零 IO**。提示词拼装与解析都做成纯函数，能单测，不依赖 db/db/网络。
 * 3. **解析容错优先**。模型会抖：标签写错、只开不闭、把内容写在标签外。
 *    解析器宁可把无标签的部分当成 narrative，也不能丢内容。
 */

/** 一个分区的定义。`kind: yaml` 表示这一区是键值对，前端可以按行渲染成状态面板。 */
export type ZoneSpec = {
  /** 标签名，必须能当 XML 标签用（字母开头，只含字母数字下划线连字符） */
  zone: string;
  /** 给人看的名字，也写进提示词 */
  label: string;
  /**
   * yaml：键值对（状态栏）；markdown：自由文本（正文/心声）；
   * list：一行一个选项；table：两列以上的数值表（好感度、势力值这类）
   */
  kind: "yaml" | "markdown" | "list" | "table";
  /** 额外的写作要求，接在标签说明后面 */
  instruction?: string;
  /** false = 这一区不输出（用户关掉了） */
  enabled?: boolean;
};

/** 默认四分区：正文 / 状态 / 心声 / 行动。短小，够撑起"像剧本"的体感。 */
export const DEFAULT_STORY_ZONES: ZoneSpec[] = [
  { zone: "narrative", label: "正文", kind: "markdown" },
  {
    zone: "status",
    label: "状态",
    kind: "yaml",
    instruction:
      "只写会随剧情变化的客观状态（地点、时间、持有物、关系数值）。没有变化就省略这一区。",
  },
  {
    zone: "thoughts",
    label: "心声",
    kind: "markdown",
    instruction: "角色此刻没说出口的想法，一到两句。玩家看得到字，但角色不会承认说过。",
  },
  {
    zone: "actions",
    label: "可选行动",
    kind: "list",
    instruction: "3 到 4 条，每条一句话，是玩家可以接着做的事。",
  },
];

function usableZones(zones: ZoneSpec[]): ZoneSpec[] {
  return zones.filter((z) => z && z.enabled !== false && /^[A-Za-z][\w-]*$/.test(z.zone));
}

/**
 * 拼出"必须按分区输出"的系统提示词片段。空清单返回空串，行为与未接入时一致。
 */
export function zoneInstructions(zones: ZoneSpec[] = DEFAULT_STORY_ZONES): string {
  const list = usableZones(zones);
  if (!list.length) return "";

  const lines = [
    "",
    "",
    "【输出格式·硬性约定】",
    "下面这套尖括号标签是程序读取用的，不是给人看的装饰。渲染器只认这些标签：",
    "  写成 <narrative>…</narrative> → 渲染成正文段落",
    "  写成 **正文** 或 【正文】 或 ## 小标题 → 不会被识别，会当成一整段普通文字显示。",
    "所以：每一个分区都必须用它自己的标签包起来，标签名一字不差（区分大小写），",
    "不可省略、不可改名、不可嵌套、不可用 Markdown 语法替代。",
    "标签之外不要写任何字 —— 不要写思考过程、分析、计划、解释或英文说明。",
    "回复必须从第一个分区标签开始、到最后一个分区标签结束。",
  ];
  for (const z of list) {
    const hint =
      z.kind === "yaml"
        ? "（每行一个「键: 值」）"
        : z.kind === "list"
          ? "（每行一条，行首不加符号）"
          : z.kind === "table"
            ? "（每行一条「| 名称 | 数值 |」，最多三列，不要写表头分隔线）"
            : "";
    lines.push(
      `<${z.zone}>…${z.label}…</${z.zone}>${hint}${z.instruction ? ` ${z.instruction}` : ""}`,
    );
  }
  lines.push("");
  lines.push("正确示例（照这个形状写）：");
  lines.push(list.map((z) => `<${z.zone}>\n（${z.label}内容写在这里）\n</${z.zone}>`).join("\n"));
  lines.push("");
  lines.push(
    "正文写作要求：第二人称「你」视角；对话用「」包裹；短句、克制、贴合场景氛围；自然承接上文的动作与对白。",
  );
  return lines.join("\n");
}

export type ZoneBlock = {
  zone: string;
  label: string;
  kind: ZoneSpec["kind"];
  content: string;
};

export type ParsedStoryReply = {
  /** 按出现顺序的分区块；未知标签归到 kind='markdown'。 */
  blocks: ZoneBlock[];
  /** 标签之外漏出来的文字（模型没按格式写）。非空时前端应当照样显示，不能丢。 */
  stray: string;
  /** 是否真的解析出至少一个已知分区 —— false 说明这一轮模型没按契约走。 */
  conformed: boolean;
};

const TAG = /<([A-Za-z][\w-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/g;

/**
 * 把模型回复切成分区块。
 *
 * 容错规则（都是有意的）：
 * - 只开不闭的标签：当成普通文字留在 stray 里，不猜它到哪里结束。
 * - 标签外的文字：进 stray，不丢。
 * - 未知标签：保留为 markdown 块（以后加新分区不用改解析器）。
 * - 已知分区一个都没有：conformed=false，调用方应该把整段当普通回复渲染。
 */
export function parseStoryReply(
  text: string,
  zones: ZoneSpec[] = DEFAULT_STORY_ZONES,
): ParsedStoryReply {
  const specs = new Map(usableZones(zones).map((z) => [z.zone, z]));
  const source = typeof text === "string" ? text : "";
  const blocks: ZoneBlock[] = [];
  let cursor = 0;
  let stray = "";

  TAG.lastIndex = 0;
  for (let m = TAG.exec(source); m; m = TAG.exec(source)) {
    if (m.index > cursor) stray += source.slice(cursor, m.index);
    const zone = m[1];
    const spec = specs.get(zone);
    blocks.push({
      zone,
      label: spec?.label ?? zone,
      kind: spec?.kind ?? "markdown",
      content: m[2].trim(),
    });
    cursor = m.index + m[0].length;
  }
  if (cursor < source.length) stray += source.slice(cursor);

  return {
    blocks,
    stray: stray.trim(),
    conformed: blocks.some((b) => specs.has(b.zone)),
  };
}

/**
 * 一轮回复是否"值得展示成分区" —— 给调用方一个单一判断点。
 * 模型偶尔整段不按格式写，这时应该回落到普通 markdown 渲染，而不是显示一排空块。
 */
export function shouldRenderZones(parsed: ParsedStoryReply): boolean {
  return parsed.conformed && parsed.blocks.some((b) => b.content.length > 0);
}

/**
 * 客户端渲染能力 → 服务端该下发哪些分区。
 *
 * 这是「能力协商」的服务端一半：客户端只上报它渲染得了的分区名，
 * 服务端就只给这些分区写指令。没协商过的旧客户端不传，按全量下发
 * （与改造前一致，不会因为升级服务端而让旧 App 少见到内容）。
 *
 * 不认识的**名字**直接丢掉（不报错）：客户端可能比服务端新，报了个我们还
 * 没有校验规则的分区；丢掉比让它污染指令更安全。
 *
 * 返回空数组表示「客户端一个都不支持」—— 调用方应据此判定不该进分区模式，
 * 而不是下发一份它渲染不了的全量契约。
 */
export function zonesForNames(
  names: readonly string[] | undefined | null,
  /** 服务端已启用的可选分区（来自 STORY_OPTIONAL_ZONES 白名单） */
  optionalEnabled: readonly ZoneSpec[] = [],
): ZoneSpec[] {
  // 没上报能力的旧客户端：只给默认分区。绝不能把可选分区塞给它 ——
  // 它渲染不了 table，会显示成一堆竖线。
  if (!names || !names.length) return DEFAULT_STORY_ZONES;
  const wanted = new Set(names.map((n) => n.trim()).filter(Boolean));
  return [...DEFAULT_STORY_ZONES, ...optionalEnabled].filter((z) => wanted.has(z.zone));
}

/** 合法的分区名（给接口校验用；新增分区时这里要同步）。 */
export const STORY_ZONE_NAMES: readonly string[] = DEFAULT_STORY_ZONES.map((z) => z.zone);

/**
 * 可选分区：注册在这里，但**默认不启用**。
 *
 * 这是 P3 的扩展路径 —— 加一种新分区只需要两步：
 *   1. 在下面加一条（声明 zone / label / kind / 写作要求）
 *   2. 服务端把它加进 STORY_OPTIONAL_ZONES 白名单
 *
 * 旧客户端不会收到它：P2 的能力协商会按客户端上报的 zones 过滤掉。
 * 这就是「加分区不再需要等所有 App 升级」的原因。
 */
export const OPTIONAL_STORY_ZONES: ZoneSpec[] = [
  {
    zone: "stats",
    label: "数值",
    kind: "table",
    instruction: "只写发生变化或玩家关心的项，没有变化就省略整个分区。",
  },
];

/** 可选分区的名字，供客户端声明能力、服务端校验白名单。 */
export const OPTIONAL_STORY_ZONE_NAMES: readonly string[] = OPTIONAL_STORY_ZONES.map((z) => z.zone);

/**
 * 解析 table 分区的正文。
 *
 * 模型经常写成 Markdown 表格（带表头和 `|---|` 分隔线），也经常漏掉首尾的竖线。
 * 这里都容掉：空行丢掉、纯 `---` 行丢掉、行首尾竖线可有可无。
 * 解析不出来就返回空数组 —— 调用方应回落到普通文本，不要显示空表。
 */
export function parseTableRows(content: string): string[][] {
  const rows: string[][] = [];
  for (const raw of (content ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // Markdown 分隔行：|---|:--:|---|
    if (/^\|?[\s:|-]+\|?$/.test(line) && line.includes("-")) continue;
    const cells = line
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());
    if (cells.every((c) => !c)) continue;
    rows.push(cells);
  }
  return rows;
}
