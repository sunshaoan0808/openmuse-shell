/**
 * 剧本分区契约 —— 实现在 `packages/domain/src/story-zones.ts`。
 *
 * 为什么放共享包：前端也要用同一个解析器。mobile 从不跨到 `apps/server`
 * （项目边界），只从 `packages/domain` 取。放一份实现、两处引用，
 * 避免解析规则在服务端和客户端各写一遍再慢慢漂移。
 */
export {
  DEFAULT_STORY_ZONES,
  type ParsedStoryReply,
  type ZoneBlock,
  type ZoneSpec,
  parseStoryReply,
  shouldRenderZones,
  zoneInstructions,
} from "../../../../packages/domain/src/story-zones.ts";
