# TODO / 路线图

> 最后更新：2026-12-06 · 分支 `apk/preview`
> 本次更新：新增「📖 剧本模式（P3 提案）」一节 —— 与 dianziji 的剧本引擎对比 + 分阶段工作量，**未开工**

## 🛑 事故记录（2026-10-14 下午）

- [x] **「发消息没回复 + 第二条一直排队」——两件独立故障，都已修**
      1. **空回合被当成成功**（真病根）：`MODEL=nvidia/nemotron-3-super-120b-a12b` 是推理模型，
         实测短消息（「给我讲个笑话」）会**把 800 token 预算全烧在 reasoning 上、`content` 返回 `null`**；
         服务端把这个「没有产出的回合」记成 `succeeded` → 客户端永远收不到回复 → 那条消息留在待发箱，
         下一条就一直「排队中」。证据：直连网关实测 `content=空 reasoning=951字 ctok=800`。
         处置：① `MODEL` 换成 `nvidia/nemotron-3-ultra-550b-a55b`（实测三次全部有正文，且比 120B 更快，
         5.7s vs 10.7s）；② 把那轮 `turns` 记录回滚成 `interrupted` → 服务端续跑巡检自己补答成功
         （回复已入库，客户端重开即同步到）。
         **待修（需改 `model.ts`）**：给主对话调用加大 `max_tokens`；空 `content` 判为失败而不是成功；
         `reasoning_content` 有内容时回退展示。这条不修，换模型只是绕过概率。
      2. **服务宕机 15 次**：我派给 dsh 的 P0 任务在 `apps/server/src/engine/model.ts` 留下语法错误
         （`Expected ")" but found "]"`），而 OpenMuse 是 **tsx 直跑源码** → 启动即崩、systemd 反复重启。
         处置：dsh 半成品完整存档在 `~/backups/dsh-p0-20261014T163117/`（`work.patch` + `tool-executor.ts`），
         回滚 4 个文件后服务恢复 200。**教训：派 agent 改「源码直跑」的线上服务所在仓库 = 定时炸弹**；
         现在改为**在副本 `/home/ubuntu/openmuse-dsh` 里干活**，并在工作单里加了硬约束 7/8/9
         （不许碰线上树、每改一个文件就跑一次 typecheck、交付前连续两次干净）。

## 🔴 待人工操作（agent 权限之外）

- [ ] **APK 打包被 GitHub 挡住** —— fork `sunshaoan0808/openmuse` 的 Actions 被停用，
      手动触发返回 `HTTP 422: Actions has been disabled for this repository`。
      已排除的可能（均有实测证据）：账号级（同账号 `quill-server` 10/13 成功、`drama-service` 10/14 在跑）、
      上游（`CopilotKit/openmuse` 10/13 成功）、仓库权限位（API 返回 `enabled:true`，关掉再打开 + 单独
      `workflow enable` 均无效）、push 触发（当天 push 未产生任何运行 → 整个 Actions 都停了）。
      **修法**：打开 <https://github.com/sunshaoan0808/openmuse/actions> ，点横幅里的
      `I understand my workflows, go ahead and enable them`。
      **✅ 已用「备选」绕开（2026-10-14）**：新建非 fork 公开仓库
      <https://github.com/sunshaoan0808/openmuse-shell>（361 文件、单次提交的脱敏快照，
      Actions 实测 `enabled=true / allowed=all`，三个工作流均 active）。出包走它的
      **Build Android APK** 工作流，输入 `api_url` / `build_type` / `abis`。
      脱敏过程与差异说明见该仓库的 `SANITIZED.md`。
      **✅ 已出包（2026-10-14）**：run `#38575268187` 全绿（Android SDK/NDK 安装 8 分钟 + 构建，14:00:54Z 完成），产物 `openmuse.apk` 50.6MB / arm64-v8a / versionName 0.1.0 / v2 签名块正常，已放到 `APK_DIST_DIR` 并由 <https://openmuse.claw.ssan.me/download/openmuse.apk> 分发（HTTP 200 实测，`sha256 52200c7b…bf3e`；旧包留档 `openmuse-2026-10-04.apk`）。包内含三条客户端修复（会话续期回写 / 静默断流看门狗 / 发送门禁拆除）+ 服务端自动续跑。构建注解提示 `actions/setup-java@v4` 与 Node 20 系列已弃用，后续升级到 v5 即可。
      ⚠️ 同时修掉两处**必须不再犯**的问题（详见下一条）：真 key 曾进过测试文件、
      `.openmuse-mastra/`（28MB Postgres 数据目录）曾被我提交入库 —— 两者均已从工作树
      **与全部历史**中清除，并强推 fork。
      ⚠️ **该 zen key 已公开过，需轮换**（网关在 mesh 内网 `192.0.2.1:9527`，外部还需 mesh 权限，
      但既然公开过就应视为已泄露）。
- [ ] **🔐 凭据泄露善后：轮换 zen 网关 key（需人工，agent 无法自助轮换）**
      事情经过：`tests/memory-sediment.test.ts` 里我写「凭据拦截」单测时，用了**真 key**
      （长度 16、`sha256` 头 `fde627a1`，与服务启动自检打印的指纹逐位一致）当"假样本"，
      随提交 `8977cfe` 推到了**公开 fork**。
      已做：① 该文件里的 key 换成真·假值；② `git filter-branch` 重写全部历史 + 强推 fork；
      ③ **从公网克隆回来独立复扫**：186 个提交、真 key 出现 0 次、工作区 0 命中。
      剩下必须你做的：**轮换这个 key**（清除历史不等于没泄露过；网关在 mesh 内网
      `192.0.2.1:9527`，外部还要 mesh 权限才能用，但按"已泄露"处理）。
      新 key 请落到本机一个 600 文件里（例如 `~/zen-key.txt`），我来更新 `.env`（600、已 gitignore），
      不要再贴进聊天或写进代码/测试/文档。
- [ ] **🔐 运行时数据目录曾入库（已清除）** —— `.openmuse-mastra/`（Mastra 开发时的 Postgres
      数据目录，981 文件 / 28MB / 含 WAL）被我提交进了库，且随公开 fork 可见。
      根因：`.gitignore` 忽略了 `.openmuse/` 却漏了 `.openmuse-mastra/`。
      已做：补 `.gitignore`、`git rm --cached`、连同 `.openmuse-api.log` 与
      `apps/worker/om_*.mjs`、`zh_*.mjs`（共 20 个一次性探针脚本）一起从**全部历史**抹除，
      仓库体积 55MB → 14MB。工作区文件保留，本机开发不受影响。
- [ ] **Hermes 网关重启** —— `model.default` 已从 550B 改为更强的 `nemotron-3-super-120b`，
      需重启 Hermes 进程才生效；重启会掐断当前会话，所以要在会话外执行。

## 🟡 进行中：从柳如烟（Ruyan AI）合并机制

平台不同（OpenMuse 移动端 + Node，柳如烟 Windows 桌面 + Python），**只移植机制，不搬代码**。

- [x] **① 人设分文件** —— `engine/personas.ts` 加载 + Schema v2 逐条校验；`conversation.ts` /
      `mastra-engine.ts` 两个引擎接线；App「人格与记忆」角色选择器；`GET /personas`
- [x] **② 记忆温度模型** —— `engine/memory-temperature.ts`：🔥/🌡️/❄️ 三档 + `<!-- locked -->`
      免衰减 + 温热 14 天降冷存 + 按温度排序 + token 预算截断
- [x] **②b 记忆自动沉淀** —— `engine/memory-sediment.ts`：一轮结束后把「既有记忆 + 刚发生的一轮」
      交给模型，只取结构化 JSON（`{"add":[...],"revise":[{"id":"短标识","text":"..."}]}`），
      再经 `rememberMemory()` 落库。revise 让模型能主动纠正矛盾记忆，并留 `revisedFrom` 痕。
      闸门：<5 字或纯应答不调模型、同一 owner 15 秒内只跑一次、凭据正则拦截、
      `max_tokens=1200`（推理模型会把预算吃光，给少了 content 为 null）。
      接线：`app.ts` 回合结束后调用，静默失败。
      **真机验证**：真网关 + `openai/gpt-oss-20b`，12.8s 准确提取一条新事实，
      没有重复记已有的「白虎」，寒暄未误记。
- [x] **②c 记忆去重 / 归并** —— `engine/memory-dedupe.ts`：归一化（全角转半角 + 只留 `\p{L}\p{N}`）
      后按 key 分组归并，保留信息量最大的写法、温度取高者、写 `updatedAt`。
      写入侧 `remember_fact` 改走 `rememberMemory()`；存量清理脚本 `scripts/dedupe-memories.ts`
      （默认 dry-run）。**实测库里 3 条 → 2 条**。
      仍留一条**语义冲突**待人工定夺：`我的代号是「青龙」。`(03:49) vs `我的代号是「白虎」。`(04:20/06:21)
      —— 内容不同，归并不动它（只做形式归并，不做语义判断）。
- [x] **③ 情绪引擎** —— `engine/emotion.ts`：关键词打分 → 否定/强度语境过滤 → 角色 7 维光谱加权
      → 弧线累积（同情感连续升温、切换平滑过渡、峰值追踪）。上游 `emotion_updater.py` 407 行。
      **移植时修掉上游两个 bug**（都与中文无词边界有关）：否定窗口右边界用
      `text[pos:].split()[0]` 在无空格中文下等于整段剩余文本，且关键词自身含否定词会自我抵消
      （「不要脸」判成被否定）。已改为只扫关键词前 4 字。
      接线：`app.ts` 回合结束后 `advanceEmotionFromTurn()` 落 `kind='emotion'` 记录，
      `loadAssistantContext()` 下一轮注入。用真实角色文件端到端验证：三轮对话把情绪
      从「开心 0.71」推到 0.95 再切「感动 0.75」。
      待办：另一条引擎路径（`conversation.ts` 自带引擎）尚未挂同一个钩子 —— 线上是 mastra，暂不影响。
- [ ] **④ 社交图谱** —— 上游 `social_graph.py` 1005 行，多角色关系演化
- [ ] **⑤ 圆桌 / 多角色同席** —— 产品级差异点，等 ②③ 站住再做

## 🔧 已修复的环境问题（2026-10-14）

- [x] **OpenMuse 的模型链路此前是断的**：`.env` 里 `OPENAI_API_KEY` 是 17 字符的占位符
      （`loca…`），`MODEL=openai/nemotron-3-super-120b-a12b` 的前缀也不对 ——
      实测该 id 会被网关拒（`400 付费模型不可用`），占位 key 一律 `401 Invalid API key`。
      已改为真 zen key + `MODEL=nvidia/nemotron-3-super-120b-a12b`（`.env` 权限 600），
      并新增 `SEDIMENT_MODEL=openai/gpt-oss-20b`。服务重启后启动日志无 shadowed 警告,
      即 `.env` 生效。**注意**：库内最近一次真实对话是 2026-10-05，之后没人用过，
      所以这个断链一直没被发现。
- [x] **网关的可用模型有付费限制**：zh 网关（`192.0.2.1:9527`）对未带 `:free` 的付费模型返回
      `400 付费模型不可用，请使用免费模型（:free 后缀）`。已实测可用的有
      `nvidia/nemotron-3-super-120b-a12b`、`openai/gpt-oss-20b`、`ministral-8b-latest`；
      不可用：`nvidia/nemotron-3-nano-30b-a3b`、`mistral-small-latest`。
- [x] **推理类模型的小 `max_tokens` 会拿到空 `content`**：额度会被 `reasoning_content` 吃光
      （实测 `max_tokens=10` 时 `content` 为 `null`）。沉淀调用已设为 1200。
- [ ] **`192.0.2.3:9527` 直连已被禁用**：返回 `403 直连已禁用: 本机请求必须经隐私网关
      (http://127.0.0.1:18712/v1)`。文档里那套"从东京打 .3:9527"的做法已过时；
      本机可用的入口是 `192.0.2.1:9527`（`.3:18712` 从本机不可达）。

## 🐛 真机问题

- [x] **把「重试」搬到服务端（TG 模型的第 ⑥ 条，此前只落了一半）**（2026-10-14）
      用户原话（9-29 就提过）：「**用户端要求无感，重试动作要做到服务器端**」。当时查完是
      "只落了一半"：服务端那半（幂等追加 / SSE tee 后台落库 / seq 游标）做了，
      **客户端那半补了，但"重试在服务端"始终没做**。
      对应改动两件：
      - **B：拆掉客户端发送门禁**。原 `flush()` 是
        `if (!loaded || !isReady || runLock.current || agent.isRunning) return;` ——
        `agent.isRunning` 会因静默断流永远挂着 true，于是之后每条消息都发不出去。
        而服务端本来就有并发护栏（`durable-runner`：同轮重复忽略 / 同会话第二轮排队），
        这层门禁既多余又脆弱。现在客户端只负责"把消息送出去"，忙就抛 `QueueBusyError`
        让位重试（不计失败）；能不能发由服务端回答（`releaseStaleRun()` 问一次 turn 状态）。
      - **C：服务端自动续跑**（`engine/turn-resume.ts`）。判据：turn 是 failed/interrupted
        + 最后一条用户消息没有助手回复 → 服务端自己补跑。有界（同一轮最多 2 次、
        间隔 ≥30 秒、次数落盘），走 **HTTP 自请求**复用整条既有链路（tee 落库 / turn 记录 /
        durable-runner 幂等），不另写一份"跑一轮"的实现。周期 60 秒，启动时立刻跑一遍
        （服务重启打断的轮次正是这时候补上）。
      **真机验证**：构造"未被回答的用户消息 + interrupted 的 turn"→ 巡检自己捡起
      （`[resume] 服务端续跑第 1 次 …`），5 秒后助手回复落库，全程无客户端参与；
      另外库里 2 条 **9-30 遗留**的中断轮次也被自动补跑成 succeeded。
      守卫：`tests/turn-resume.test.ts` 9 例 + `apps/mobile/test/send-gate.test.ts` 3 例
      （后者验证过：把旧门禁加回去即红）。
      **注意：B 是客户端改动，要重打 APK 才生效；C 是服务端，已生效。**
- [x] **第二条消息永远「排队中」，服务端收不到任何请求**（2026-10-14 用户真机撞到，已修）
      症状：第一条消息正常收到回复；第二条一直显示「排队中」，服务端日志里只有
      `GET /api/agent` / `GET /api/workspace` 轮询，**没有任何 `POST .../run`**；
      服务端 turn 表显示第一条已 `succeeded`。
      根因：跨境链路上 run 的长连接常被掐，而"流断了"**不一定触发 onError**
      （服务端 tee 了后台一支，回复照样落库）。这种"静默断流"下客户端已把回复捞回来、
      界面也不报错，但 **`agent.isRunning` 一直挂着 true** —— `flush()` 的守卫
      （`if (... || agent.isRunning) return`）于是把之后每条消息都挡回去，永远排队。
      （既有的 `recoverDroppedTurn` 只负责"把回复捞回来 / 重发一次"，**不收回运行态**。）
      修法：加看门狗 —— 判据用**服务端的 turn 记录**（权威）：客户端的 turn 已终态
      （succeeded/failed/interrupted）而客户端还说在跑，等 6 秒宽限期后 stopAgent
      复位客户端状态机（服务端早已跑完，停止请求是幂等的）。
      纯函数落在 `apps/mobile/src/run-watchdog.ts`，单测 `apps/mobile/test/run-watchdog.test.ts`
      （4 例，含"服务端还在 running 时绝不能误收"）。
      **注意：这是客户端修复，要重打 APK 才对现有手机生效。**
- [x] **聊天一直 401，但同一把 key 用 curl 却 200**（2026-10-14 用户真机撞到，已修）
      症状：app 聊天报 `Runtime info request failed with status 401` / 网关侧
      `401 Invalid API key`；**同一把 key 用 curl 或直接调 agent（同一段代码）都是 200**，
      只有走 HTTP 聊天这条路才 401。
      根因链（用本地回声代理抓包定位，非猜测）：
      1. CopilotKit 运行时**按设计**把入站 `authorization` 转发到 agent 上 ——
         默认黑名单只挡 `x-forwarded-*`/`x-real-ip` 之类代理头，**不挡 authorization**
         （见 `ForwardHeadersConfig` 文档与 `DEFAULT_DENY_HEADER_NAMES`）
      2. `@ag-ui/mastra` 把 agent 的 headers 塞进模型调用的 `modelSettings.headers`
      3. 于是 app 的会话令牌（`Bearer <43 字>`）**覆盖了 provider 的 apiKey**，被当模型 key 发给网关
      修法：`new CopilotRuntime({ ..., forwardHeaders: { deny: ["authorization"] } })`
      （两条运行时分支都要加）。守卫：`tests/copilotkit-forward-auth.test.ts`（验证过会红）。
      排查手段留档：`scripts/echo-proxy.py`（回声代理，只记头指纹）+ `scripts/check-sdk-call.ts`
      + `apps/server/src/index.ts` 的 `[config]` 启动自检（打印 key 长度/前缀/sha256 前 8 位）。
- [x] **聊天报 401「Runtime info request failed」且会话过期后不自愈**（2026-10-14 用户真机撞到）
      症状：自己的 API 全部正常（`/api/workspace` 200），唯独聊天一直 401，
      且**必须冷启动 App 才恢复**。
      成因：服务端会话 24 小时过期；`api.ts` 的 401 续期只更新自己的副本并 `saveToken`，
      **不更新 `App.tsx` 的 `token` state**；而 CopilotKit Provider 的 headers 正是从这个
      state 来的，它不走那条续期钩子 —— 于是永远拿着死令牌。
      修复：续期成功后 `setToken(session.token)`（`App.tsx`），库侧 `setHeaders` 的 effect
      会把新令牌同步给 runtime 客户端。已加回归守卫 `apps/mobile/test/token-refresh.test.ts`
      （验证过：撤掉修复即红）。
      **注意：要重打 APK 才对现有手机生效** —— 当前包遇到同样情况仍是冷启动解决。

## 🟢 产品与杂项

### 从 Meta Muse 吸收什么（计划已立，未开工）

对标产品 `com.facebook.aura`（Muse）的 APK 已拆解分析，结论与分阶段计划在
**`docs/计划-吸收Meta-Muse.md`**，类名索引在 **`docs/reference/muse-app/结构索引.md`**。

三条可量化的差距（2026-12-07 实测）：

| 维度 | Muse | 我们 | 
|---|---|---|
| 工具描述长度 | 平均 589 字 · 最长 2502 | 平均 202 · **0 条 >500** |
| 审批粒度 | 10 种 payload 类型 | 3 档 risk，仅 1 个工具标注 |
| 渲染契约 | 19 种卡片 + 能力协商 + 兜底 | 4 分区，两端写死，无协商 |

顺序：**P0 工具描述 → P1 审批分级 → P2 能力协商 → P3 分区扩展（评估后）**。
前两步不动数据契约，可独立上线；P2 动协议，必须最后做。

- [x] P0 工具描述审计（22 条）—— `c107965` 实测：无可测量改善，两个真风险已记录
- [x] P1 审批分级（7 种动作 + 唯一映射，22 工具全标）—— `aa1c614`
- [x] P2 渲染能力协商 + Unrenderable 兜底 —— `c27a2af` 真跑截包验证
- [x] P3 分区种类扩展（`table` + `stats`，默认关闭）—— `0d48033`

明确不吸收：机密 VM 租约体系、Skill-as-connector 模型、Bloks 服务端驱动 UI。
理由见计划文档第六节。


- [ ] **人设编辑器** —— 角色现在是磁盘文件，用户改不了；已有 `SCHEMA.md` 图纸 + 14 个样板可用
- [ ] **角色资产授权边界** —— `apps/server/personas/{templates,runtime}` 源自柳如烟，为
      **CC BY-NC-ND 4.0**（禁再分发 / 禁演绎），已 gitignore 不入库、未拷立绘。**对外分发的产物
      必须自行撰写角色内容**，只可借鉴结构。详见 `apps/server/personas/ORIGIN.md`。
- [ ] **Deva（Linux 实验台）** —— 是否做 systemd 常驻；550B 已恢复健康，是否从 `super-120b` 换回

## 已完成：工具执行收口（nanoMuse 机制落地 P0，2026-10-15）

- [x] **单一执行咽喉** `apps/server/src/engine/tool-executor.ts`：拒绝名单 → 评估（静态 `risk` + 逐次 `assess`）
      → 判定要拦就拦 → 放行 → 执行 → 结果脱敏 → 审计。固定顺序，两个引擎都只能经它。
- [x] **接线点只有一处**：`tool-kit.ts` 的 `instrument()`（`forAgUi` / `forMastra` 都先 map 它）。
      改动 3 文件 +55/−2 行 + 2 新文件；守卫测试钉住「真正执行工具的位置只剩 5 个文件」。
- [x] **行为兼容**：没声明 `risk`/`assess` 的工具，返回值同一对象、抛错同一 Error 实例（用 `assert.equal` /
      错误同一性钉住）。线上实测 `browse_web` 一轮：`[audit] … outcome=ok` 出现，原有 `[tool] …` 留痕一字未变。
- [x] **拒批措辞**：`Sentinel 拦下了「x」：…。Do not retry the same call——…`（敏感能力 / `egress: review` /
      声明 `warnings` 三类命中即拦）。审批的真正往返留给 P1。
- [x] 门禁：`pnpm test` **597/597**（基线 582 + 新增 15）、`pnpm typecheck` 干净（各连续两次）。
- 交付单：`docs/任务单回报-nanoMuse-P0.md`（含 grep 证据、未做项、P1 建议）。
- **过程教训**：dsh 两轮不合格 —— 第 1 轮在共享线上树留语法错（服务崩 15 次），第 2 轮把工具抛错吞成
  `{error}` 打挂 `site-accounts`（582→581）并自述「环境问题」；返工轮 52 分钟零进展且改出多余括号。
  **自主 agent 会系统性把失败归因于环境** —— 门禁必须由派单方自己跑，不能采信它的自述。
- [ ] **P1（下一单）**：审批往返（一次性 → 会话内/24h，grants 落库）→ 标记 3-5 个真需要策略的工具 →
      污点追踪（读私有数据后外发强制审批）→ 审计落库（Activity 可查「为什么被拦」）。
- [ ] **已知缺口**：自带引擎的 `stateTools`（`AGUISendStateSnapshot/Delta`，纯客户端状态搬运）与 JEV 路径
      （`jev/tools.ts`，`JEV_MODE=off`）尚未纳入咽喉；现有工具**尚未**标 `sensitive`/`moderate`（策略决策，另单）。

### P1a 审计落库（已派单 dsh 完成；门禁与线上实测由派单方执行）

- [x] 咽喉每条判定落 Postgres `records`（`kind='audit'`）：字段含 `tool/owner/threadId/risk/outcome/target/egress/durationMs`
    与**被拦时的 `reason`**；查询入口 `GET /audit` 与 `GET /api/audit`（取数用会话 owner，`?owner=` 只做一致性校验，
    不一致返回 403 —— 防读越权，比原单更严）。
- [x] 控制台 `[audit] …` 行**一字未改**；`persistAudit` 不 await、同步抛错与异步 reject 都吞掉 →
    工具返回值/抛错实例/耗时不受落库影响（硬契约，单测用同一性断言钉死）。
- [x] 门禁（派单方自己跑）：副本与主仓均 `pnpm test` **616/616**（基线 597 + 新增 19）、`pnpm typecheck` 退出码 0；
    `tests/` 既有文件未被改、无 `.bak` 垃圾、源码级守卫「执行点只有那 4 个文件」保持绿。
- [x] 线上真落库实测（重启 `openmuse.service` 后）：`browse_web` 一轮 → 库里 `…|browse_web|ok|safe|-|3426ms`；
    systemd 注入 `TOOL_DENY_LIST=browse_web` 再跑 → `…|browse_web|blocked|safe|工具「browse_web」在拒绝名单里|1ms`（0ms=连执行都没执行）。
- ⚠ **踩坑记录（查明是我自己的操作失误，非应用问题）**：`.env` 原本**不以换行结尾**，我用 `echo >>` 追加
      `TOOL_DENY_LIST` 时把它**粘到了 `SEDIMENT_MODEL` 行尾**，于是名单没生效、还把 `SEDIMENT_MODEL` 写脏（已修复并复核）。
      按行正确追加后，`.env` 路径**正常生效**（实测 `outcome=denied (0ms)` + 库里 `blocked` + reason）。
      **教训：往这类无尾换行的 `.env` 追加键值前先补换行；还原时不能只按行首匹配删。**

### P1b 审批往返（服务端）（已派单 dsh 完成；门禁与线上实测由派单方执行）

- [x] 三种授权语义落 Postgres `kind='grants'`：`once`（下一次同工具/同线程调用放行，**原子消耗**，并发只过一次）、
      `session`（同 thread + 同进程实例，重启即失效）、`24h`（`expiresAt=授权时刻+24h`，owner 内任意线程）。
- [x] 咽喉判定顺序：**拒绝名单（最高优先，有名单即使有 grant 也拦，且不吃掉授权）** → 有效 grant 命中放行（审计记 `granted:<scope>`）
      → 静态 risk / 逐次 assess → 无 grant 则登记 `kind='approvals'` 待审批 + 回灌「等待审批」文案（别重试 / 已通知用户 / 批准后同一调用会成功）。
- [x] REST：`GET /approvals`、`POST /approvals/:id/approve {scope}`、`POST /approvals/:id/deny`，两种前缀（`/api/*` 与裸路径）都挂鉴权；
      取数一律用会话 owner，非法 scope→400、别人的/不存在的 id→404。
- [x] 门禁（派单方沙箱外自跑）：副本与主仓均 `pnpm test` **636/636**（基线 616 + 新增 20）、`pnpm typecheck` 退出码 0、
      `[audit]` 行未动、源码级守卫「执行点只有那 4 个文件」保持绿、`tests/` 既有文件未被改、无垃圾文件。
- [x] **线上三轮实测**（临时给 `browse_web` 加一行 `risk:"sensitive"`，脚本自动还原）：
      拦（`outcome=awaiting_approval` + pending 行）→ `GET /approvals` 取到 → `approve{once}` 写出 grant →
      放行（`outcome=granted:once`，`consumedAt` 落上）→ **再拦（新 pending）**；全链路语义正确。
- ⚠ **教训（写进派单规范）**：① 第 1 轮在"正要写测试文件"处收工（实现已改 +325/−15，但 0 新测试、0 回报）→ 发返工单后补齐；
      ② 它在**自己的沙箱里**跑全量测试得 627/9 并归因"内核不许 user namespace"，派单方在沙箱外实测 636/636 全绿 ——
      **agent 自述的门禁数字不可信，正反两个方向都会错**；③ harness 写文件带 umask 077，产出的测试文件是 600，并入主仓要 `chmod 644`。

### P1c App 侧审批入口 + 工具风险标注（派单三轮被网关吃光，由派单方接手实现）

- [x] App 侧：`apps/mobile/src/approvals.ts`（纯逻辑：pending 过滤/时间倒序/坏行兜底/三档标签/非法 scope 本地拦/幂等键）、
      `api.ts` 三个方法（listApprovals / approveApproval / denyApproval，POST 带幂等键、沿用 401 续期重试）、
      `approval-card.tsx`（形制对齐 activity-card 的任务行）、并入 `ActivityScreen`（"等你复核"计数含待审批 +
      "等你确认"区块，沿用 `BUSY_POLL_MS` 轮询，取不到时安静降级）；未碰 `chat.tsx`、无新页面/导航/配色/依赖。
- [x] 门禁：`pnpm test` **646/646**（基线 636 + 新增 10）、`pnpm typecheck` 根+mobile 退出码 0；提交 `a373f79` 推 fork。
- [x] **工具风险标注**（策略项，用户点头后执行）：`page_act` / `site_account` / `git_push` → `sensitive`（拦下 + 待审批）；
      `git_commit` / `workspace_write_file` / `workspace_edit_file` / `save_document` / `delegate_task` / `create_goal` /
      `remember_fact` / `search_mail` / `read_mail_thread` / `read_image` → `moderate`（放行但必进审计）。共 13 个。
- [x] 线上真实链路验证（真工具 `site_account`）：拦下（`outcome=awaiting_approval` + pending 行）→ REST 批准 `once`
      （写出 grant）→ 同一提示再跑**工具真执行**（`outcome=ok|sensitive`，真写出 `site_accounts` 记录）；测试数据已清理。
- ⚠ 未覆盖：桌面控制类工具（`computer-tools.ts` 那批）不在咽喉内，标不了（P1d 缺口）；`read_pages`/`page_elements` 等
  只读浏览类暂标默认（`safe`），等污点追踪（P1d）再决定要不要提升。
- ⚠ 又一次实锤：网关 `Service temporarily overloaded` 时 OpenMuse 收空回合却记 `succeeded` —— 见上文"空 content 判成功"病根。

### P1d 咽喉缺口收口 + 污点追踪（派单再次被网关吃光，由派单方接手实现）

- [x] **缺口一（真缺口）**：`tanstack-agent.ts` 把 `stateTools`（`AGUISendStateSnapshot`/`Delta`）裸塞进
      `chat({ tools })`，绕过咽喉 → 改为走 `forAgUi(stateTools)`（同一套 `instrument`，不复制第四份实现）；
      新增源码级守则钉住（`forAgUi(stateTools` 必须存在、`...stateTools]` 不许再出现）。
- [x] **缺口二**：`jev/tools.ts` 当前无消费者（`JEV_MODE=off`）→ 文件顶部写明"消费者必须经 `instrument`/咽喉"，
      并由守则读这段说明兜住（接上时不许直接 `tool.execute()`）。
      **纠正旧判断**：`computer-tools` 其实一直在咽喉里（经 `forAgUi`/`forMastra`），其 `execute` 吞错返回 `{error}` 是工具既有契约。
- [x] **污点追踪**：`engine/taint.ts`（按 owner+thread、进程内存）+ 工具声明 `readsPrivate` / `outward`；
      咽喉判定顺序不变，污点作为**额外审批触发**（线程带污点 + 外发 ⇒ 必审批，理由点名污染来源工具）；
      读私有数据在执行前打污点（**fail closed**：执行报错也算读过）；靠授权放行的外发清除污点（once）；线程间隔离。
      已标：`search_mail`/`read_mail_thread`/`read_image` = readsPrivate；`site_account`/`page_act`/`git_push` = outward。
- [x] 门禁：污点测试 **8/8**、守卫 **17/17**、全量 **661/661**（651 基线 + 10 新增）、typecheck 根+mobile 退出码 0。
- [x] **线上真实验证**（临时把 `save_document` 标 outward 以隔离"污点"这一因）：线程 A 先 `search_mail`
      （邮箱未连接但污点照打）→ `save_document` 被拦，库里理由点名 `search_mail`、journal `risk=moderate outcome=awaiting_approval`；
      干净线程 B 同一工具 `ok`（不误伤）。收尾还原干净。
- ⚠ 派单账：本轮 dsh 跑 66 分钟、**74 次 60s 静默超时（≈37 分钟纯等待）**、重试预算耗尽 exit=1、零产出 → 派单方接手。

### 待办（用户明确：先挂着，不动手）

- [ ] **zen 网关加"整请求总 deadline"**。现状：客户端最坏等待 = (池内重试 + 跨池 fallback 级数) × 首字超时(25s) + 挂起窗口(30s)；日志见过 `[fb:nvidia] stage 1/4` → 病理情况 ≈130~150s（实测有一发 step-5 干等 150s 零字节）。`gateway.js` 里**没有**总预算常量，纯 env 封不了顶；也不能调小 `ZEN_TTFB_TIMEOUT`（健康模型首字实测能到 20s，会被误杀）。
      建议实现：env 开关 `ZEN_REQUEST_DEADLINE_MS`（默认关闭 → 行为不变），跨阶段生效，超时直接回可读错误；附单测；改 `ZEN_FALLBACK_CHAIN_*` 时必须同步 `FALLBACK_IMAGE_CAP`（网关源码自带约束）。
      已做的一半（2026-10-15）：`ZEN_HANG_TIMEOUT_S` 900→25（代码下限 30）、`ZEN_HANG_SAME_STATUS_MAX` 12→3，容器已重建 + `(healthy)`。

### 模型策略（2026-10-15 用户指定）

- dsh 默认 → `deepseek-v4.1-flash-free`（流式工具调用探针 OK，22.5s）；**备份顺序**：
  muse-spark-1.3 → 550B → muse-glimmer-30b → muse-spark-1.2 → nemotron-3-ultra-free → super-120b → north-mini-code → mimo → space-bunny（垫底）。
  验证：loader `exit=0`/0 告警、`--dump-config` 默认=deepseek、3080 仍 401。备份：`~/.dsh/profiles/web/cordis.patch.yml.bak-before-model-order`。
- OpenMuse `MODEL` → `deepseek-v4.1-flash-free`（原 550B）；重启后启动日志 `model=deepseek-v4.1-flash-free`，线上真跑一发得 `3 加 4 等于 7。` ✓
- 网关侧今天已有 `deepseek-v4.1-flash-free` 的 NV/OR 兜底链登记（非本次改动）。

### P2 并行派出（2026-10-15，两棵副本、两条上游路由）

- **P2a · 记忆整理的"代码裁决"**（`docs/任务单-openmuse-P2a.md`）：词表约束（合并不得凭空造词）+
  删除上限（单次 ≤20%、删后 ≥4 条）+ **用户手写条目永不自动删** + `kind='memory-log'` 可回滚日志（含 `rollbackMemoryLog`）。
  **✅ 已完成并提交 `10c19d3`** —— 派单跑满 7200s 上限（18 次 idle/9 空回复）、交回时 typecheck 红且缺 guards 与回报 → **派单方接手补完**。
  接手时发现真问题：**二元组词表会误杀正常改写**（既有回归锁 `tests/memory-sediment.test.ts:178` 变红）→ 裁决降到**单字层**（功能字免疫 + 60% 未知二元组软网）。
  门禁：**739/739**、typecheck 干净、P2a 未改任何既有测试文件。线上（真库）四验全过：修正落库+日志、造词被拒且原记录未动、手写条目未被删、回滚复活且幂等。
- **P2b · 授权升级成"限定能力"**（`docs/任务单-openmuse-P2b.md`）：授权键带 target（`tool:target`）+ 多目标每个都要被覆盖 +
  带 warning 的调用**只给 once** + 待审批**超时即拒绝** + `GET/DELETE /api/grants` 可撤销（越权 403）。
  **✅ 已完成并提交 `45f646e`** —— 三轮派单全被上游吃掉（44s `overloaded` / 28 步中 16 次 idle 只落 2 行 / 29s `overloaded`）→ **派单方接手实现**。
  门禁：**702/702**（当时基线）、typecheck 干净；线上验证 6 项（410 / 404 / 降档 once+target / 列表 / 越权 403 / 撤销幂等）。
  唯一偏离：既有 `tests/tool-approval.test.ts` 仅 +4 行 fixture 必填字段（断言未动）。
- **⚠ 教训（已写进 P2a 回报）**：同一文件被两单并行改动时，**合并必须按提交序打补丁，不能整文件覆盖** ——
  这次把 P2a 的 `app.ts`（基于 P2b 之前的版本）盖进主仓，冲掉了 P2b 的三处路由改动，主仓一度 10 红，补回后恢复 739/739。
- **还没派**：① 给 `web_fetch`/`send_mail` 等工具补 `targets()` 声明（P2b 的 §2.1 目前没有工具用它）；
  ② App 侧"已授权限"列表 + 一键撤销（服务端已就绪）+ 审批卡三档问句文案；
  ③ §4.7 小件（SKILL.md 两段式索引、阶梯 the ladder、配额先预留后结算 + 并发上限、日志只打 id 前缀 + 请求关联 id、`next_wake_at` 唤醒契约）；
  ④ §4.6 多端 seq/cursor 增量同步（**决定做多端之前不动**）。

## 📖 剧本模式（P1+P2+P3 已完成；**尚未在真机跑过一局完整对比**）

> **进度（2026-12-07）**：P1（分区输出契约）+ P2（会话级开关）已落地并真跑验证 ——
> `bb18d04` 服务端契约 · `8a92a93` 前端分区渲染 · `370a21c` 会话级开关 ·
> `c9a617b`+`2864d5c` mastra 路径接上开关。
> 真跑结果（cpa deepseek-v4.1-flash）：`<narrative>/<status>/<thoughts>/<actions>` 四分区齐全，
> 状态区为「键: 值」，行动区四条可点选项。823 测试绿。
> **下一步**：按下面「建议只做 P1+P2」的判断，跑几局真实长剧情看塌不塌，再决定要不要 P3。

> 背景：拿 dianziji（电子姬，`/home/ubuntu/sanqian` 镜像）与 OpenMuse 的 persona 引擎做了逐项对比。
> 结论：**目标若真是"玩剧本"，dianziji 明显更强，且差距不在模型质量，在剧本工程的完整度。**
> 本节的计划是"补齐这条差距"，不是"复刻 dianziji"。

### 对比结论（评估依据，勿重复调研）

| 维度 | dianziji | OpenMuse 现状 |
|---|---|---|
| 内容单位 | 卡（slots/openings/lorebook/imagePack/CSS 皮肤） | persona 模板（16 个，纯人格） |
| 输出形态 | 结构化分区 `scene/narrative/status/action` | 纯文本 |
| 数值系统 | 好感度 / 情愫值 + `delta` 更新 | 7 维人格光谱（静态配比，非动态数值） |
| 选项交互 | `action` 四选一，点击即发送 | 无 |
| 配图 | 794 张 / 11 组 / 按轮数解锁 | 无 |
| 世界书 | 28 条，关键词命中注入 | 无对应机制 |
| 快捷指令 | 10 条（"睡到明天早上"） | 无 |
| 上下文压缩 | 最近 40 条 → 梗概 + 事件六元组 + 编年史 | 分层记忆沉淀 + 温度衰减 |
| 情绪 | 情愫值数值变化 | 关键词打分 + 7 维加权 + 时序弧线（**OpenMuse 更强**） |
| 角色成长 | 卡是静态的 | 5 层可变性（GENOME/SOUL/PERSONALITY/IDENTITY/运行时）**OpenMuse 更强** |

**关键判断**：dianziji 强在剧本外壳（分区契约 + 事件记忆），OpenMuse 强在角色内核（情绪弧线 + 记忆温度 + 可变性分级）。
要做剧本，缺的是外壳，不是内核。

### 工作量评估（读码实测，非估算）

基线：`npm test` **739/739 全绿**；`db` 是 schemaless 的 `records(owner,kind,id,data)`，
加新 `kind` **不需要迁移**。

| 阶段 | 内容 | 工作量 | 交付 |
|---|---|---|---|
| **P1** | 分区输出契约（先非流式解析） | 1.5 天 | 结构化分区 + 前端分块渲染 |
| **P2** | 剧本模式开关（与 agent 模式隔离） | 0.5 天 | 两条路径互不污染 |
| **P3** | 事件记忆（梗概 + 六元组） | 3 天 | 长剧情不塌 |
| **P4** | 卷折叠（事件 ≥8 折叠成编年史） | 1 天 | 超长剧本 |
| **P5** | 回归 + 真实跑局 | 1 天 | 739 不破 |

**最小可用（P1+P2）= 2 天。**

### P1 · 分区输出契约（1.5 天）

**改法**：照 `jevInstructions()` 的模式加条件拼接，不动 agent 路径。

```typescript
// engine/chat-prompt.ts —— 与 jevInstructions 同构
export function zoneInstructions(zones: ZoneSpec[]): string {
  return "每次回复必须把所有内容放进下列分区标签（标签名一字不差、" +
         "不可省略、不可嵌套），标签之外不要写任何字..." +
         zones.map(z => `<${z.zone}>\n…${z.label}…\n</${z.zone}>${z.instruction}`).join("\n");
}
```

| 文件 | 改动 |
|---|---|
| `engine/chat-prompt.ts` | +40（函数 + ZoneSpec） |
| `engine/assistant-context.ts` | +20（zones 拼进 block） |
| `packages/domain/src/agent.ts` | +15（类型） |
| `apps/mobile/src/assistant-markdown.ts` | +80（解析分区、分块） |
| `apps/mobile/src/chat.tsx` | +60（按 zone 分支渲染） |

**三个真实风险（按严重度排）**

1. **流式撕裂**（最易低估）：SSE 逐 delta 推，分区标签会跨 chunk 断开（`<narra` + `tive>`）。
   **决定：第一版等 `TEXT_MESSAGE_END` 再整段解析**，牺牲 1~2 秒流式感换实现简单。
   后续若要流式，再写增量状态机。
2. **agent 模式被污染**：OpenMuse 核心是 agent（调工具/写文件），分区标签可能与工具调用打架
   （模型把 `delegate_task` 塞进 `<narrative>`）。**必须做成模式开关**，默认关。
3. **双引擎共用提示词**：`conversation.ts` 与 `mastra-engine.ts` 共用 `chat-prompt.ts`。
   好在分区解析在前端做，后端不用改，风险可控 —— 但两个引擎都要实测一遍。

### P3 · 事件记忆（3 天）

**照 dianziji 的结构抄，不抄它的提示词**（那是它的产品资产，且对方是镜像站，提示词无授权）。

```
每 N 轮 → 模型整理 →
  【梗概】3-6 句
  【事件】六元组：轮次 / 地点 / 人物 / 事件 / 后果 / 悬
  【卷】事件 ≥8 条折叠成编年史（200-300 字/章）
```

| 文件 | 改动 |
|---|---|
| `engine/story-memory.ts`（新建） | ~350 |
| `engine/assistant-context.ts` | +30（注入梗概+事件） |
| `apps/server/src/app.ts` | +15（回合结束触发） |
| `tests/story-memory.test.ts`（新建） | ~200 |

**可直接复用**：`memory-sediment.ts` 的 `extractTurnTexts()` 正好是"取最后一轮用户+助手文本"，
事件整理挂它的触发点，不用新写调度。

**白捡的四个坑**（dianziji 代码里已踩过，注释写明了）：

1. **卷折叠守卫**：`n` 只增不减，否则回溯删改后会折出空卷 / `n` 倒退
2. **事件去重**：`eventDedupKey` 防同一事件反复入库
3. **「悬」要克制**：只记"有人明确提出将来要兑现的事"（约定/承诺/没答复的要求）；
   身份未揭、真相不明这类谜**留空** —— 否则模型会往这塞一堆氛围描写
4. **瞬态标志先清再落盘**：`_summarizing = false` 必须在 `persistSessions()` **之前**，
   否则重启后整理永久短路（上游真 bug）

### 建议只做 P1+P2，先不碰 P3

理由：分区契约才是"剧本感"的来源 —— 没有它，输出就只是普通对话，加多少记忆都不像剧本。
而事件记忆与现有 `memory-sediment` + `memory-temperature` **功能重叠**：
一个是按剧情结构切，一个是按事实切。硬塞进去有浪费。

**决定点**：P1+P2 完成后跑几局真实长剧情，看塌不塌，再决定要不要 P3。

### 三个前置条件（不是工程问题，但会卡住产品）

1. **persona 模板不够用**：16 个模板是"人格"不是"剧本"。要真玩起来还缺开场白、世界书、
   配图库、皮肤 —— 这是**内容工作**，接口留好但得有人写卡。**一张完整的卡约 2~3 小时人工。**
2. **没有配图能力**：dianziji 那张卡 794 张配图按轮数解锁，OpenMuse 完全没有。
   要做得接生图（可挂 sanqian 的 bridge :3320），**另算 2~3 天**，且生成图一致性远不如手挑。
3. **⚠️ 许可边界（硬约束）**：`apps/server/personas/{templates,runtime}` 源自柳如烟，
   **CC BY-NC-ND 4.0（禁再分发 / 禁演绎）**。若把剧本功能做成可分发产品，**这个许可会卡住**。
   抄 dianziji 的**机制**可以（算法思路），**别抄它的提示词和卡内容**。

### 开工前必须确认

- [ ] 用户确认是否要开工 P1+P2（2 天）
- [ ] 确认在**副本树**里做（`/home/ubuntu/openmuse-dsh`），不碰线上树 —— 见上方案例「派 agent 改源码直跑的线上仓库 = 定时炸弹」
- [ ] 先写最小验证：拿现有 persona 加分区契约，跑一局对比效果，再决定是否往下推


## 📦 上游停维：不跟改名，不再合并（2026-12-07 核实）

> 结论先说：**上游已终结，我们不跟。** 本仓从此是自有主干，不再以 `origin/main` 为合并目标。

### 事实（逐条可复核）

上游 `CopilotKit/openmuse` 在 2026-11 做了三件事，之后停维：

| 提交 | 日期 | 内容 |
|---|---|---|
| `7771e2d` | 11-13 | OpenMuse 整体改名 **OpenFuse**：全仓路径、包名、Expo slug/scheme、bundle id、`OPENMUSE_*` 环境变量、Render 服务与磁盘名、Docker 镜像 tag 全换 |
| `67580f1` | 11-17 | 仓库链接指向 `CopilotKit/openfuse` |
| `34007f1` | 11-25 | 告知读者「OpenFuse 现在在 OpenBot 里」 |

上游 README 现在挂着：

```
> [!IMPORTANT]
> OpenFuse is no longer maintained. We've merged it into OpenBot as a skin.
![Status: no longer maintained]
```

即：**以 OpenBot 的一个 skin 形态收编，本仓不再演进。**

### 规模

```
分叉点   ebf276a (2026-09-29 Render blueprint #86)
上游领先 147 个提交（71 fix / 15 docs / 8 chore / 6 feat / 5 perf）
剔除文档、改名、依赖升级后   121 个实质提交
净变化   +12965 / −43523（改名+大重构的噪音，不是真实工作量）
```

### 分级结果：能摘的基本没有

上游 78 个 fix/perf/harden，按 PR 号与已摘清单比对 → **已摘 9 个，剩 69 个**。
再按「是否碰过我们改过的 328 个文件」分级：

| 级 | 数量 | 实际可用 |
|---|---|---|
| A（零重叠） | 3 | **1** |
| B/C（有重叠） | 66 | 手搬成本高 |

三个 A 级逐一验过：

- `303efbd` computer Unicode 修复 → **不适用**：本仓没有 `computer-e2b-desktop.ts`
- `b420872` Windows 测试跳过 → **不适用**：给 Windows CI 的
- `2c83474` 后台错误码保留 → **已经有了**：`apps/server/src/log.ts` 第 3-8 行就是它

### 为什么剩下的不值得搬

不是省事，是**上游修的东西我们大半没在用**：

```
gmail.ts      ← 本仓不存在（没有 Gmail 集成）
calendar.ts   ← 本仓不存在
monitors.ts   ← 本仓不存在
```

69 个未摘提交里，Gmail / Calendar / Monitors 这几类占绝大多数 —— 对应模块在我们这里都没有，摘过来就是死代码。
还在用的（computer / browser / search / finance 的 CSV 部分）落在 B/C 级，那些文件我们改得比上游深（自建状态机、活动折叠、JEV、剧本分区），手搬等于重写。

### 因此

- **不跟改名。** 改名是纯返工，且会破坏现有的部署与 App（`OPENMUSE_ACCESS_KEY`、data dir、容器名、Expo bundle id 全要跟着动），而停维的上游不会再给下一版。
- **不再 merge。** 只保留「按需摘单个补丁」的能力：先按 PR 号查是否已摘，再看目标文件在不在本仓。
- **停维意味着没有后续改动了。** 以后的连接器适配、模型升级、bug 修复都得自己做，不要再指望上游。
- 上游最终状态留档在 `origin/main` 的 `34007f1`，只作历史参照。

### 已摘记录（避免重复摘）

已落地的上游补丁（PR 号）：`#80 #97 #146 #169 #195 #196 #197 #202 #203`
对应合并提交：`852c755`（15 个）· `9f2c0de`（MIME 折行 + 无时区日历）· `b8984c4`（限流 / 签名链接方法限定 / 监控 diff）

---

## 💳 模型通道（2026-12-07 切换）

- **生产（`/home/ubuntu/openmuse/.env`）现走 cpa 付费**：`http://192.0.2.3:8317/v1`
  + `deepseek-v4.1-flash`。原因：zen 免费池（`192.0.2.1:9527`）的 `/v1/models` 正常，
  但补全请求 45s 零字节，网关返回 `502 connect ECONNREFUSED 192.0.2.4:8787` ——
  是它自己的上游掉了。
- 备份：`.env.bak-20261207-092538`（zen 配置，改回去直接覆盖 + 重启）。
- **cpa 是 round-robin**：opencode 与 commandcode 两家轮流出这个型号，commandcode
  key#1 余额耗尽时约 1/4 概率 400。表现为 App 偶发报错，不是代码问题。
  要严格只走 opencode，得在 CPA 侧把 commandcode 置 `disabled: true`（用户在 CPA 操作）。
- 切回免费池的条件：zen 的补全请求能稳定返回正文（不是只看 `/v1/models`）。

## ⚠️ 运维耦合点（改配置前必读）

### TRUST_PROXY 依赖反向代理设置 `X-Forwarded-For`

- `.env` 现在是 `TRUST_PROXY=true`，**前提是 openresty 反代确实覆写了来源**。
- 反代配置在 **1Panel openresty 容器**里：
  `/usr/local/openresty/nginx/conf/conf.d/openmuse.claw.ssan.me.conf`
  三个 location（`/api/health`、`/api/session`、`/`）都设了
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`，所以当前是安全的。
- **改了这个文件、或换成别的反代却没带这个头** → 应用层限流会把所有请求算到同一个 IP
  （全站共享 120/min），或者调用方伪造 `X-Forwarded-For` 绕过限流。
- 验证方法：连打 130 次 `/api/health`，应看到 ~115 个 200 + ~15 个 429。
  若全部 200，说明限流拿不到区分度。

### 免费模型额度会滚动耗尽

- 网关的免费池按模型单独限额，会 429、也会自己恢复（实测同一模型先 429 后 200）。
- 换模型前先探测，不要凭印象：
  ```bash
  OPENAI_BASE_URL=<base> python3 scripts/probe_zen_models.py \
    --from-container zen-free-gateway --ssh main
  ```
- 只打印模型名与状态码，不打印密钥；脚本不硬编码任何内网地址。

### 上游已停维，不再有补给

OpenMuse → OpenFuse → 并入 OpenBot 当皮肤（2026-11-25 停维）。
`upstream/main` 仍可 fetch，但只用于参考；已摘完 18 个适用补丁（见上文 merge 提交）。
之后所有修复都得自己做。
