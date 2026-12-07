import { useMemo } from "react";
import {
  type ImageStyle,
  Pressable,
  Text,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";
import Markdown from "react-native-markdown-display";
import { assistantMarkdown, tidyAssistantText } from "./assistant-markdown";
import {
  type StoryReply,
  parseActionItems,
  parseStatusRows,
  storyRenderPlan,
  zoneIcon,
} from "./story-render";
import { parseTableRows } from "../../../packages/domain/src/story-zones";
import { colors } from "./ui";

/**
 * 剧本分区渲染 —— 把一轮回复按 正文 / 状态 / 心声 / 行动 分开显示。
 *
 * 为什么值得单独一个组件：分区不是排版偏好，而是**信息层级**。
 * 正文是"发生的事"，状态是"客观事实"，心声是"角色没说出口的"，
 * 行动是"你可以做什么"。四种东西混成一段散文，玩家就得自己从里面挑。
 *
 * 兜底原则：这个组件只负责"看起来像剧本"。任何一环判断不成立
 * （没分区 / 分区全空 / 调用方没开），都返回 null 让调用方走普通 markdown，
 * 绝不吞掉内容 —— 模型偶尔不按契约写，用户不该看到空气。
 */

export function StoryReplyView({
  reply,
  style,
  onAction,
}: {
  reply: StoryReply;
  style?: Record<string, ViewStyle | TextStyle | ImageStyle>;
  /** 点行动选项时把文本填进输入框（不自动发送，玩家还要能改） */
  onAction?: (text: string) => void;
}) {
  const plan = useMemo(() => storyRenderPlan(reply), [reply]);
  if (!plan) return null;

  return (
    <View>
      {plan.map((block, index) => {
        const key = `${block.zone}-${index}`;
        if (block.zone === "narrative") {
          return (
            <View key={key} style={index > 0 ? { marginTop: 12 } : undefined}>
              <Markdown markdownit={assistantMarkdown} style={style}>
                {tidyAssistantText(block.content)}
              </Markdown>
            </View>
          );
        }

        if (block.zone === "status") {
          const rows = parseStatusRows(block.content);
          if (!rows.length) return null;
          return (
            <View key={key} style={statusCard}>
              <Text style={zoneTitle}>{zoneIcon("status")} 状态</Text>
              {rows.map((row, i) => (
                <View key={`${row.key}-${i}`} style={statusRow}>
                  {row.key ? <Text style={statusKey}>{row.key}</Text> : null}
                  <Text style={statusValue}>{row.value}</Text>
                </View>
              ))}
            </View>
          );
        }

        if (block.zone === "thoughts") {
          return (
            <View key={key} style={thoughtBlock}>
              <Text style={zoneTitle}>{zoneIcon("thoughts")} 心声</Text>
              <Text style={thoughtText}>{block.content}</Text>
            </View>
          );
        }

        if (block.zone === "actions") {
          const items = parseActionItems(block.content);
          if (!items.length) return null;
          return (
            <View key={key} style={{ marginTop: 12 }}>
              <Text style={zoneTitle}>{zoneIcon("actions")} 下一步</Text>
              {items.map((item, i) => (
                <Pressable
                  key={`${item}-${i}`}
                  onPress={() => onAction?.(item)}
                  disabled={!onAction}
                  style={({ pressed }) => [
                    actionRow,
                    pressed && onAction ? actionRowPressed : null,
                  ]}
                >
                  <Text style={actionText}>{item}</Text>
                  <Text style={actionArrow}>›</Text>
                </Pressable>
              ))}
            </View>
          );
        }

        // 未知分区（服务端以后加的）：按普通 markdown 显示，带上标签名当标题
        return (
          <View key={key} style={{ marginTop: 12 }}>
            <Text style={zoneTitle}>
              {zoneIcon(block.zone)} {block.label}
            </Text>
            <Markdown markdownit={assistantMarkdown} style={style}>
              {block.content}
            </Markdown>
          </View>
        );
      })}

      {/* 标签外漏出来的文字：模型没按格式写，照样显示，不能丢 */}
      {reply.stray ? (
        <View style={{ marginTop: 12 }}>
          <Markdown markdownit={assistantMarkdown} style={style}>
            {reply.stray}
          </Markdown>
        </View>
      ) : null}
    </View>
  );
}

// 状态卡是最"信息"的一区：实底、紧凑、无彩色边，靠密度和小字取胜，
// 不与正文抢注意力（之前用浅蓝边+左条，反而和行动项撞成一片）。
const statusCard = {
  marginTop: 14,
  paddingVertical: 11,
  paddingHorizontal: 13,
  borderRadius: 8,
  backgroundColor: colors.card,
  borderWidth: 1,
  borderColor: colors.line,
};

const statusRow = {
  flexDirection: "row" as const,
  flexWrap: "wrap" as const,
  marginTop: 4,
};

const statusKey = {
  color: colors.muted,
  fontSize: 12,
  marginRight: 10,
  minWidth: 52,
  paddingTop: 1,
};

const statusValue = {
  color: colors.text,
  fontSize: 14,
  lineHeight: 21,
  flexShrink: 1,
};

// 心声是最轻的一区：只有一道竖线 + 斜体，不放颜色不放边框。
const thoughtBlock = {
  marginTop: 14,
  paddingLeft: 12,
  borderLeftWidth: 2,
  borderLeftColor: colors.blueDark,
  opacity: 0.85,
};

const thoughtText = {
  color: colors.muted,
  fontSize: 14,
  lineHeight: 21,
  fontStyle: "italic" as const,
};

// 行动项是唯一"可操作"的一区：用主色边框 + 底色，和只读卡片区分开。
// 没有 hover 的移动端，靠 pressed 反馈 + 右侧箭头表达"可按"。
const actionRow = {
  marginTop: 7,
  paddingVertical: 11,
  paddingHorizontal: 13,
  borderRadius: 8,
  borderWidth: 1,
  borderColor: colors.blueDark,
  backgroundColor: colors.card,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  justifyContent: "space-between" as const,
};

const actionRowPressed = { opacity: 0.6, backgroundColor: colors.sky };

const actionText = { color: colors.text, fontSize: 15, flexShrink: 1, paddingRight: 8 };
const actionArrow = { color: colors.blueDark, fontSize: 18, opacity: 0.7 };

const zoneTitle = {
  color: colors.muted,
  fontSize: 11,
  fontWeight: "600" as const,
  marginBottom: 7,
  letterSpacing: 0.6,
};
