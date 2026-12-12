import { CopilotKitProvider } from "@copilotkit/react-native/headless";
import { BlurView } from "expo-blur";
import * as FileSystem from "expo-file-system/legacy";
import { StatusBar } from "expo-status-bar";
import {
  Bell,
  Check,
  Lightbulb,
  type LucideIcon,
  Menu,
  MessageCircle,
  PanelsTopLeft,
  Shapes,
  SquareCheck,
  X,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  AppState,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import type { Section, Workspace } from "../../packages/domain/src";
import { pickActiveTask } from "./src/active-task";
import { AgentActivityScreen, AppsScreen, GoalsScreen, IdeasScreen } from "./src/agent-ui";
import { AgentWorkspaceProvider, useAgentPhase, useAgentWorkspace } from "./src/agent-workspace";
import {
  apiUrl,
  createSession,
  defaultApiUrl,
  loadAccessKey,
  loadApiUrl,
  loadToken,
  MuseApi,
  saveAccessKey,
  saveApiUrl,
  saveToken,
  setUnauthorizedHandler,
} from "./src/api";
import { AvatarPanel } from "./src/avatar-panel";
import { browserSite } from "./src/browser-address";
import { ChatScreen, WorkspaceTools } from "./src/chat";
import { ComputerDraftProvider } from "./src/computer-drafts";
import { installCrashHandler } from "./src/crash-log";
import { CrashNotice } from "./src/crash-notice";
import { Details } from "./src/details";
import { ErrorBoundary } from "./src/error-boundary";
import { hapticTap } from "./src/haptics";
import { beginUserScroll, endUserScroll } from "./src/header-collapse";
import {
  chromeHeight,
  headerScrollHandler,
  headerTranslateY,
  setChromeHeight,
  trackHeaderCollapse,
} from "./src/header-scrim";
import { BrowserScreen, CalendarScreen, FilesScreen, MailScreen } from "./src/screens";
import { ThreadsProvider, ThreadsSheet, useMuseThread } from "./src/threads";
import { Button, Card, colors, ErrorNotice, Field, IconButton, Mascot, s } from "./src/ui";
import { useAndroidKeyboardInset } from "./src/use-android-keyboard-inset";
import { type Detail, useWorkspace, WorkspaceContext } from "./src/workspace";

const nav: { id: Section; label: string; icon: LucideIcon }[] = [
  { id: "chat", label: "聊天", icon: MessageCircle },
  { id: "activity", label: "动态", icon: PanelsTopLeft },
  { id: "ideas", label: "灵感", icon: Lightbulb },
  { id: "goals", label: "目标", icon: SquareCheck },
  { id: "apps", label: "应用", icon: Shapes },
];
const titles: Partial<Record<Section, { title: string; subtitle: string }>> = {
  activity: { title: "动态", subtitle: "计划、进展、决策与结果。" },
  ideas: { title: "灵感", subtitle: "贴合你实际情况的下一步建议。" },
  goals: {
    title: "目标",
    subtitle: "长期目标与需要留意的事。",
  },
  apps: {
    title: "应用",
    subtitle: "连接、能力，以及智能体记住的东西。",
  },
  connections: { title: "应用", subtitle: "连接与能力。" },
  mail: { title: "邮件", subtitle: "你工作背后的那些对话。" },
  calendar: { title: "Calendar", subtitle: "把时间留给重要的事。" },
  browser: { title: "浏览器", subtitle: "你已连接的浏览会话。" },
  files: { title: "文件", subtitle: "文档、表单与已填写的副本。" },
};
// Muse 用一组固定几何量对齐顶栏三个控件（HatchStatusPillMetrics 的 leading/trailingChromeCenterY）：
// 左右控件的中心与中间卡片中心同高，而不是各自贴顶。
// 实测量得：卡片 y=33 高=51 → 中心 58.5；左圆钮 36pt、右胶囊 34pt 高，故 top = 59-18 / 59-17。
const CHROME_CENTER_Y = 59;

// 尽早接住全局异常：release 包里未捕获的 JS 异常就是无提示闪退
installCrashHandler();

export default function App() {
  // edge-to-edge 下 Android 不执行 adjustResize，键盘会盖住输入区；在根上补内边距统一解决
  const keyboardInset = useAndroidKeyboardInset();
  const [token, setToken] = useState("");
  const [accessKey, setAccessKey] = useState("");
  const [server, setServer] = useState(apiUrl());
  // 启动时先不起转圈：要先知道有没有存过密钥，否则就是"转圈 → 报错 → 才要密钥"
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const connect = useCallback(async (key?: string, url?: string) => {
    setBusy(true);
    setError("");
    try {
      if (url !== undefined) setServer(await saveApiUrl(url));
      const session = await createSession(key);
      setToken(session.token);
      await saveToken(session.token);
      if (key) {
        setAccessKey(key);
        await saveAccessKey(key);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // 失败时把密钥填回表单，方便直接改，不用重敲
      if (key) setAccessKey(key);
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void (async () => {
      const [savedUrl, savedKey, savedToken] = await Promise.all([
        loadApiUrl(),
        loadAccessKey(),
        loadToken(),
      ]);
      setServer(savedUrl);
      if (savedKey) setAccessKey(savedKey);
      // 有令牌就直接用（重启不必再登录一次，跨境外链路上这一步很贵）；
      // 令牌过期由 401 续期钩子兜住，续不上才回到表单
      if (savedToken) setToken(savedToken);
      // Web 验收专用（仅 dev 构建）：Web 上文件系统不可用、存不住令牌，于是"已登录"的界面在 Web 上
      // 渲染不出来 —— 顶部白带这类只在登录后出现的问题就没法量。给个假令牌只是把外壳与各页面渲染
      // 出来量尺寸（数据请求会失败，不影响布局）。真机与正式包都不受影响。
      else if (__DEV__ && Platform.OS === "web" && process.env.EXPO_PUBLIC_FAKE_TOKEN)
        setToken(process.env.EXPO_PUBLIC_FAKE_TOKEN);
      // 真机 E2E 专用（CI 的 Maestro 验收走这条）：release 包里 __DEV__ 为 false、平台也不是 web，
      // 上面那条永远不成立 → 之前 CI 装出来的包**必然是未登录态**，顶栏/文件预览那些真机判据被静默跳过。
      // 这里用一个**独立且显式命名**的变量：只有 CI 会注入它；普通构建里它不存在，行为与以前完全一致。
      else if (process.env.EXPO_PUBLIC_E2E_FAKE_TOKEN)
        setToken(process.env.EXPO_PUBLIC_E2E_FAKE_TOKEN);
      else if (savedKey) await connect(savedKey);
    })();
  }, [connect]);

  // 令牌失效时自动用存下的密钥续期（回调里只续一次，失败就交给界面提示）
  useEffect(() => {
    setUnauthorizedHandler(async () => {
      const key = await loadAccessKey();
      if (!key) return null;
      try {
        const session = await createSession(key);
        // **必须同时更新 App 的 token state**，不能只把新令牌交回调用方。
        // api.ts 收到 401 会自己续期并 saveToken，但它不碰这里的 state；而 CopilotKit
        // Provider 的 headers 正是从这个 state 来的 —— 聊天通道自己不走 api.ts 的续期
        // 钩子，于是会话一过期它就永远用着死令牌。症状：自己的 API 全部自愈（/api/workspace
        // 200），唯独聊天报「Runtime info request failed with status 401」，且必须冷启动
        // 才恢复（冷启动会从存储里读到续期后的令牌）。库侧支持轮换：
        // CopilotKitCoreReact 有 setHeaders 的 effect，props 一变就同步给 runtime 客户端。
        setToken(session.token);
        return session.token;
      } catch {
        return null;
      }
    });
    return () => setUnauthorizedHandler(null);
  }, []);
  return (
    <ErrorBoundary>
      <SafeAreaProvider initialMetrics={webFakeInsets()}>
        <StatusBar style="dark" />
        <View style={{ flex: 1, paddingBottom: keyboardInset }}>
          <CrashNotice />
          {token ? (
            <CopilotKitProvider
              runtimeUrl={`${server}/api/copilotkit`}
              headers={{ Authorization: `Bearer ${token}` }}
            >
              <WorkspaceApp token={token} />
            </CopilotKitProvider>
          ) : (
            <SafeAreaView
              style={{
                flex: 1,
                backgroundColor: colors.canvas,
                justifyContent: "center",
                alignItems: "center",
                padding: 24,
              }}
            >
              <View style={{ width: "100%", maxWidth: 420, gap: 22, alignItems: "center" }}>
                <Mascot size={72} />
                <Text
                  style={{ fontSize: 32, color: colors.text, letterSpacing: -1, fontWeight: "500" }}
                >
                  欢迎使用 OpenMuse。
                </Text>
                <Text style={[s.muted, { textAlign: "center" }]}>给你的一天留点空间。</Text>
                {busy ? (
                  <ActivityIndicator color={colors.blueDark} />
                ) : (
                  <Card style={{ width: "100%" }}>
                    <ErrorNotice error={error} />
                    <Field
                      label="服务器地址"
                      value={server}
                      onChangeText={setServer}
                      autoCapitalize="none"
                      autoCorrect={false}
                      keyboardType="url"
                      placeholder={defaultApiUrl()}
                    />
                    <Field
                      label="工作区访问密钥"
                      value={accessKey}
                      onChangeText={setAccessKey}
                      secureTextEntry
                      placeholder="实时工作区必填"
                    />
                    <Button primary onPress={() => void connect(accessKey || undefined, server)}>
                      打开工作区
                    </Button>
                    <Text style={[s.small, { marginTop: 15 }]}>
                      填你的 OpenMuse 服务器地址（例如
                      http://<你的服务器地址>:8787）。它会记在这台设备上。本地工作区无需密钥。
                    </Text>
                  </Card>
                )}
              </View>
            </SafeAreaView>
          )}
        </View>
      </SafeAreaProvider>
    </ErrorBoundary>
  );
}
function WorkspaceApp({ token }: { token: string }) {
  const api = useMemo(() => new MuseApi(token), [token]);
  const [workspace, setWorkspace] = useState<Workspace>();
  const [section, setSection] = useState<Section>("chat");
  const [detail, setDetail] = useState<Detail>();
  const [toast, setToast] = useState("");
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState<{ id: number; text: string }>();
  const refresh = useCallback(async () => {
    const snapshot = await api.request<Workspace>("/api/workspace");
    setWorkspace(snapshot);
    setError("");
  }, [api]);
  useEffect(() => {
    void refresh().catch((e) => setError(String(e)));
  }, [refresh]);
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh().catch((e) => setError(String(e)));
    });
    return () => listener.remove();
  }, [refresh]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 5500);
    return () => clearTimeout(timer);
  }, [toast]);
  const navigate = useCallback(
    (next: Section) =>
      setSection(next === "today" ? "chat" : next === "connections" ? "apps" : next),
    [],
  );
  const open = useCallback((next: Detail) => setDetail(next), []);
  const close = useCallback(() => setDetail(undefined), []);
  const ask = useCallback((text: string) => {
    setPrompt({ id: Date.now(), text });
    setSection("chat");
  }, []);
  if (!workspace)
    return (
      <SafeAreaView
        style={{
          flex: 1,
          backgroundColor: colors.canvas,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 18,
        }}
      >
        <Mascot size={56} />
        {error ? (
          <>
            <ErrorNotice error={error} />
            <Button onPress={() => void refresh().catch((e) => setError(String(e)))}>重试</Button>
          </>
        ) : (
          <>
            <ActivityIndicator color={colors.blueDark} />
            <Text style={s.muted}>正在打开工作区…</Text>
          </>
        )}
      </SafeAreaView>
    );
  return (
    <WorkspaceContext.Provider
      value={{ workspace, api, section, navigate, refresh, open, close, notify: setToast, ask }}
    >
      <AgentWorkspaceProvider>
        <ComputerDraftProvider key={token}>
          <ThreadsProvider>
            <WorkspaceShell
              detail={detail}
              toast={toast}
              clearToast={() => setToast("")}
              error={error}
              prompt={prompt}
            />
          </ThreadsProvider>
        </ComputerDraftProvider>
      </AgentWorkspaceProvider>
    </WorkspaceContext.Provider>
  );
}
/**
 * 顶栏三块控件共用的一层"真玻璃"：expo-blur 真模糊（Android 必须 dimezisBlurView，
 * 否则只有半透明底色、没有模糊）+ 一层半透明白，让底下的内容透出来。
 * 尺寸由父容器给（absoluteFill），父容器负责圆角与 overflow: hidden。
 */
/**
 * Web 验收专用：Web 版没有状态栏（insets.top 恒为 0），因此"顶部白带"这类只在真机出现的问题
 * 在 Web 上永远复现不出来 —— 前几轮 Web 检查全绿、真机仍有白带，就是这个原因。
 * 给 Web 一个假的 insets（EXPO_PUBLIC_FAKE_INSET_TOP=44）就能真量、真验；真机不受影响。
 */
function webFakeInsets():
  | {
      frame: { x: number; y: number; width: number; height: number };
      insets: { top: number; left: number; right: number; bottom: number };
    }
  | undefined {
  if (Platform.OS !== "web") return undefined;
  const top = Number(process.env.EXPO_PUBLIC_FAKE_INSET_TOP ?? 0);
  if (!top) return undefined;
  return {
    frame: { x: 0, y: 0, width: 390, height: 844 },
    insets: { top, left: 0, right: 0, bottom: 34 },
  };
}

const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

function GlassLayer({ radius = 999 }: { radius?: number }) {
  return (
    <View pointerEvents="none" style={[FILL, { borderRadius: radius, overflow: "hidden" }]}>
      <BlurView intensity={26} tint="light" experimentalBlurMethod="dimezisBlurView" style={FILL} />
      <View style={[FILL, { backgroundColor: "rgba(255,255,255,0.05)" }]} />
    </View>
  );
}

function WorkspaceShell({
  detail,
  toast,
  clearToast,
  error,
  prompt,
}: {
  detail?: Detail;
  toast: string;
  clearToast: () => void;
  error: string;
  prompt?: { id: number; text: string };
}) {
  const { workspace, section, navigate, open } = useWorkspace();
  const { data } = useAgentWorkspace();
  const { chatTrouble, runPhase } = useAgentPhase();
  // 水豚改成可拖动的浮标：位置存在本地文件里，下次启动还在老地方。
  // 不跟顶栏抢宽度，也不挡正文——用户自己挪到顺眼的地方。
  const { width: winW, height: winH } = useWindowDimensions();
  const [mascotPos, setMascotPos] = useState<{ x: number; y: number } | null>(null);
  const dragPos = useRef(new Animated.ValueXY({ x: Math.max(2, winW - 58), y: 96 })).current;
  const dragBase = useRef({ x: Math.max(2, winW - 58), y: 96 });
  const mascotPosRef = useRef({ x: Math.max(2, winW - 58), y: 96 });
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const file = `${FileSystem.documentDirectory}mascot-pos.json`;
        const info = await FileSystem.getInfoAsync(file);
        if (!alive || !info.exists) return;
        const raw = await FileSystem.readAsStringAsync(file);
        const saved = JSON.parse(raw) as { x?: number; y?: number };
        if (typeof saved.x === "number" && typeof saved.y === "number") {
          const at = { x: saved.x, y: saved.y };
          mascotPosRef.current = at;
          dragBase.current = at;
          dragPos.setValue(at);
          setMascotPos(at);
        }
      } catch {
        // 读不到就用默认位置，不影响启动
      }
    })();
    return () => {
      alive = false;
    };
  }, [dragPos]);
  const mascotBounds = useCallback(
    (x: number, y: number) => ({
      x: Math.min(Math.max(2, x), Math.max(2, winW - 58)),
      y: Math.min(Math.max(2, y), Math.max(2, winH - 150)),
    }),
    [winW, winH],
  );
  const mascotPan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 6 || Math.abs(g.dy) > 6,
        onPanResponderGrant: () => {
          // 第一次拖动前还没有位置：以当前渲染位置为准
          if (!mascotPos) {
            const at = { x: winW - 58, y: 90 };
            mascotPosRef.current = at;
            dragBase.current = at;
            setMascotPos(at);
          }
        },
        onPanResponderMove: (_, g) => {
          const next = mascotBounds(dragBase.current.x + g.dx, dragBase.current.y + g.dy);
          mascotPosRef.current = next;
          dragPos.setValue(next);
        },
        onPanResponderRelease: () => {
          const at = mascotPosRef.current;
          dragBase.current = at;
          setMascotPos(at);
          void (async () => {
            try {
              await FileSystem.writeAsStringAsync(
                `${FileSystem.documentDirectory}mascot-pos.json`,
                JSON.stringify(at),
              );
            } catch {
              // 存不下就只在本次生效
            }
          })();
        },
      }),
    [dragPos, mascotBounds, mascotPos, winW],
  );
  // 顶栏要覆盖状态栏那条区域（否则会露出一条"窄白带"），所以需要顶部安全区高度
  const insets = useSafeAreaInsets();
  const {
    selection,
    visited,
    mainId,
    loading: threadsLoading,
    error: threadsError,
    retry: retryThreads,
    enabled: richThreads,
  } = useMuseThread();
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [avatarOpen, setAvatarOpen] = useState(false);
  const { width } = useWindowDimensions();
  const desktop = width >= 900;
  const pending =
    (data?.notifications.filter((n) => !n.read).length || 0) +
    workspace.actions.filter((a) => a.status === "awaiting_review").length;
  // 服务端按插入序返回任务；直接 find 会永远命中最早那条（顶栏停在旧任务上）。
  // pickActiveTask 负责排序与「太老的『需要人』不算数」，见 active-task.ts。
  const activeTask = pickActiveTask(data?.tasks ?? [], { threadId: selection.id });
  // 本会话此刻在干什么（服务端每次工具调用都会更新）；没有就退回任务状态
  const live = data?.live?.find((activity) => activity.threadId === selection.id);
  // 顶栏是「现在在做什么」，不是地址栏：长 URL 会把一行状态撑成蓝色链接。
  // 只留域名，点开详情再看完整地址。
  const liveDetail = live?.detail
    ? /^https?:\/\//i.test(live.detail)
      ? browserSite(live.detail)
      : live.detail
    : "";
  const liveStatus = live ? `${live.text}${liveDetail ? ` · ${liveDetail}` : ""}` : "";
  // 聊天出问题时，顶栏必须先说实话：否则会出现"屏幕上是红色报错、顶栏还说正在搜索"
  // 相位（runPhase）排在服务端活动之前：思考/出字只有客户端知道，且描述的就是眼前这轮
  // 忙 = 有客户端相位（思考/出字/用工具）或上一轮出错；空闲时不显示任何文字。
  const busy = Boolean(chatTrouble || runPhase);
  const status =
    (chatTrouble ? `刚才出错了 · ${chatTrouble}` : "") ||
    runPhase ||
    liveStatus ||
    (activeTask
      ? activeTask.status === "waiting_approval"
        ? `等你确认 · ${activeTask.title}`
        : activeTask.status === "waiting_input"
          ? `还缺信息 · ${activeTask.title}`
          : activeTask.plan.find((step) => step.status === "running")?.title || activeTask.title
      : data?.tasks.some((task) => task.status === "queued")
        ? "正在接取下一个任务…"
        : "需要我就叫我");
  const title = titles[section] || titles.apps;
  const Screen =
    section === "mail"
      ? MailScreen
      : section === "calendar"
        ? CalendarScreen
        : section === "browser"
          ? BrowserScreen
          : section === "files"
            ? FilesScreen
            : section === "activity"
              ? AgentActivityScreen
              : section === "ideas"
                ? IdeasScreen
                : section === "goals"
                  ? GoalsScreen
                  : AppsScreen;
  // 顶栏高度：内容按它留内边距（照 Muse 的 HatchForegroundHeaderState.contentInsetPx），
  // 顶栏收起时也按它整体上移。两处共用一个值，免得各改各的。
  const chromeTop = chromeHeight(desktop, insets.top);
  // 位移映射的尺度：设置一次，对话页复用（两边必须一致）
  useEffect(() => setChromeHeight(chromeTop), [chromeTop]);
  const utility = ["mail", "calendar", "browser", "files"].includes(section);
  return (
    <>
      <WorkspaceTools />
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }} edges={["bottom"]}>
        <View style={{ flex: 1, width: "100%", maxWidth: 760, alignSelf: "center" }}>
          <Animated.View
            // 这里原来用 expo-blur 的 BlurView（tint=light + dimezisBlurView）。
            // 真机实测：Android 上它没能真模糊时**退化成一层白色实底**，于是整条顶栏变成
            // 从屏幕左到右的白色横带（下边缘还是硬边），三个白色控件被同色淹没 ——
            // 用户看到的就是"一个白色块"。
            //
            // 现在这条容器自己带 GlassLayer（见下面第一个子节点）：它采样的是**内容**（外壳已不再给
            // 顶部留内边距，内容从 y=0 就铺上来），所以玻璃颜色跟着所在页面走 —— 对话页是灰的，
            // 玻璃就是浅灰，状态栏那条与下面无缝。之前的问题是这条容器**没有任何背景**，
            // 露出来的是外壳底色（#FCFCFC 近白）而内容偏灰，于是每个页面顶部都有一条"白带"。
            pointerEvents="box-none"
            style={{
              // **改成绝对定位覆盖层（Muse 模型）**：这是唯一能同时满足三件事的做法 —
              //   1) 视口高度恒定 → 上面那个"每帧钉回"的反馈环彻底消失（慢滑不再闪）；
              //   2) 正文不再被"顶栏占位"推下去，而是从 y=0 铺到屏幕顶，靠**列表内部的 paddingTop**
              //      让静止时第一条消息落在顶栏下沿（滚动时正文从顶栏底下穿过 —— Muse 就是这样）；
              //   3) 位移用 transform: translateY（只动像素、不触发布局）。
              // 半透明由下面的玻璃层负责：既然正文会从底下穿过，底就必须是透的，否则就是"白条压正文"。
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              height: chromeTop,
              zIndex: 20,
              elevation: 20,
              transform: [{ translateY: headerTranslateY(chromeTop) }],
              paddingTop: insets.top + (desktop ? 12 : 2),
              paddingHorizontal: 20,
            }}
          >
            {/* 顶栏底色：**不透明白**。
                两个刻意的否定：不用 BlurView（Android 上模糊不可用会退化成白色实底），
                也不用半透明遮罩 —— 顶栏现在是**占位的布局行**（正文从它下沿开始，不会从它底下穿过），
                半透明只会让下沿那行被裁掉的字透出来，看着就是"正文被白条盖住"。
                透明只有在顶栏**浮在内容之上**时才需要。 */}
            {/* 半透明（不是不透明）：顶栏现在是覆盖层，正文会从它底下穿过 —— 不透明就等于"白条压正文"。
                0.72 是为了让穿过来的文字可读但不刺眼；玻璃层另外负责采样内容色。 */}
            <View
              pointerEvents="none"
              style={[FILL, { backgroundColor: "rgba(252,252,252,0.72)" }]}
            />
            {/* 下沿一条发丝线：边界清楚，比阴影轻，也不会在内容上投出灰雾 */}
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: 0,
                height: 1,
                backgroundColor: "rgba(19,38,49,0.07)",
              }}
            />
            <View
              style={{
                position: "absolute",
                left: 0,
                top: insets.top + CHROME_CENTER_Y - 18,
                borderRadius: 18,
                overflow: "hidden",
              }}
            >
              <GlassLayer radius={18} />
              <IconButton
                glass
                icon={Menu}
                label="打开会话与菜单"
                onPress={() => setThreadsOpen(true)}
              />
            </View>
            <View
              style={{ position: "absolute", right: 0, top: insets.top + CHROME_CENTER_Y - 17 }}
            >
              {/* 照 Muse：右侧是一个带文字的胶囊，而不是光秃秃一个图标 */}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`通知：${pending} 条未读或待处理`}
                onPress={() => open({ type: "notifications" })}
                style={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
              >
                <Bell size={19} strokeWidth={1.8} color={colors.text} />
                {pending > 0 && (
                  <View
                    style={{
                      position: "absolute",
                      top: 9,
                      right: 10,
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: colors.blueDark,
                    }}
                  />
                )}
              </Pressable>
            </View>
          </Animated.View>
          {/* 内容区：顶部留一条 10px 的缝。缝里露的是外壳底色（与顶栏同色，看不出是"白带"），
              作用是让正文不要紧贴顶栏下沿 —— 紧贴时被视口切掉的那半行读起来就是"白条压住了正文"。 */}
          <View style={{ flex: 1, minHeight: 0, paddingTop: 10 }}>
            {/* 注意：这里**不再**给顶栏留高度（顶栏是覆盖层）。静止时第一条消息落在顶栏下沿这件事，
                改由各滚动列表自己的 contentContainerStyle.paddingTop 承担（见下面的 ScrollView 与 chat.tsx）。 */}
            {section !== "chat" && (
              <ScrollView
                key={section}
                showsVerticalScrollIndicator={false}
                onScroll={headerScrollHandler(trackHeaderCollapse)}
                // 只有用户真的碰过才让顶栏收起（否则页面打开时的程序化滚动会把顶栏收掉）。
                // onTouchStart 也接上：原生上比 BeginDrag 更早，Web 上 RN-Web 根本不派发 BeginDrag。
                onScrollBeginDrag={beginUserScroll}
                onTouchStart={beginUserScroll}
                // 抬手后的惯性滑动也算用户滑动（触摸窗口 1.2 秒）
                onScrollEndDrag={endUserScroll}
                onMomentumScrollEnd={endUserScroll}
                scrollEventThrottle={16}
                contentContainerStyle={{
                  paddingHorizontal: desktop ? 42 : 22,
                  paddingBottom: 28,
                  // 顶栏是覆盖层 → 静止时给正文让出顶栏的高度（滚动时这段 padding 随内容滚走，正文顶到屏幕最上）
                  paddingTop: chromeTop + 10,
                }}
                keyboardShouldPersistTaps="handled"
              >
                {utility && (
                  <Button
                    small
                    style={{ alignSelf: "flex-start", marginBottom: 18 }}
                    onPress={() => navigate("apps")}
                  >
                    返回应用
                  </Button>
                )}
                <Text style={[s.title, { fontSize: 25, marginBottom: 22 }]}>{title?.title}</Text>
                <ErrorNotice error={error} />
                <Screen />
              </ScrollView>
            )}
            <View
              style={{
                display: section === "chat" ? "flex" : "none",
                flex: 1,
                paddingHorizontal: desktop ? 42 : 17,
              }}
            >
              {richThreads ? (
                <>
                  <ErrorNotice error={threadsError} />
                  {threadsError ? (
                    <Button onPress={retryThreads}>重试主聊天</Button>
                  ) : threadsLoading ? (
                    <ActivityIndicator color={colors.blueDark} />
                  ) : null}
                  {!threadsLoading && selection.id !== mainId && (
                    <Text style={[s.small, { textAlign: "center", marginBottom: 8 }]}>
                      侧边聊天
                    </Text>
                  )}
                  {visited.map((thread) => (
                    <View
                      key={thread.id}
                      style={{ display: selection.id === thread.id ? "flex" : "none", flex: 1 }}
                    >
                      <ChatScreen
                        thread={thread}
                        active={section === "chat" && selection.id === thread.id}
                        prompt={selection.id === thread.id ? prompt : undefined}
                      />
                    </View>
                  ))}
                </>
              ) : (
                <ChatScreen prompt={prompt} active={section === "chat"} />
              )}
            </View>
          </View>
          <View
            style={{
              paddingHorizontal: 22,
              paddingTop: 10,
              paddingBottom: desktop ? 22 : 7,
              alignItems: "center",
            }}
          >
            {/* 照 Muse：底部就是几个图标铺在底色上，不套整块白底容器 */}
            <View
              style={{
                flexDirection: "row",
                width: "100%",
                maxWidth: 370,
              }}
            >
              {nav.map((item) => {
                const active = section === item.id || (item.id === "apps" && utility);
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="tab"
                    accessibilityLabel={item.label}
                    accessibilityState={{ selected: active }}
                    onPress={() => {
                      hapticTap();
                      navigate(item.id);
                    }}
                    style={{
                      flex: 1,
                      height: 44,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: active ? "#F0F1F2" : "transparent",
                      borderRadius: 28,
                    }}
                  >
                    <item.icon size={22} strokeWidth={1.7} color={colors.text} />
                  </Pressable>
                );
              })}
            </View>
          </View>
          {/* 水豚卡片：**不跟着顶栏滑走**（用户要求"水豚保留"）。
            「水豚固定层」挂在内容区与底栏**之后**（父容器最后一个子节点），并加 zIndex:30 +
            elevation:30（Android 上 zIndex 常不生效，必须配 elevation 才真正抬层）：
            正文滚动时会上移，层级不够就会被正文盖住（用户反馈「不是最前端/滑动被盖住」）；
            pointerEvents=box-none → 抬层但不挡底下的操作。 */}
          <View pointerEvents="box-none" style={FILL}>
            <Animated.View
              {...mascotPan.panHandlers}
              style={{
                position: "absolute",
                zIndex: 30,
                elevation: 30,
                transform: [{ translateX: dragPos.x }, { translateY: dragPos.y }],
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开状态与审批（可拖动）"
                onPress={() => setAvatarOpen(true)}
                style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
              >
                {/* 竖排：水豚在上，任务进度在下（用户要求） */}
                <View
                  style={{
                    alignItems: "center",
                    gap: 3,
                    paddingHorizontal: 6,
                    paddingVertical: 5,
                    borderRadius: 16,
                    backgroundColor: busy ? colors.card : "transparent",
                    shadowColor: "#000",
                    shadowOpacity: busy ? 0.08 : 0,
                    shadowRadius: 10,
                    shadowOffset: { width: 0, height: 3 },
                    elevation: busy ? 6 : 0,
                  }}
                >
                  <Mascot size={30} variant={data?.identity.avatar} />
                  {busy && (
                    <Text
                      numberOfLines={2}
                      ellipsizeMode="tail"
                      style={{
                        maxWidth: 132,
                        fontSize: 11,
                        lineHeight: 14,
                        textAlign: "center",
                        color: colors.muted,
                      }}
                    >
                      {status}
                    </Text>
                  )}
                </View>
              </Pressable>
            </Animated.View>
          </View>
        </View>
        {!!toast && (
          <View
            pointerEvents="box-none"
            style={{ position: "absolute", bottom: 94, left: 20, right: 20, alignItems: "center" }}
          >
            <View
              style={[
                s.row,
                {
                  gap: 10,
                  padding: 14,
                  backgroundColor: colors.text,
                  borderRadius: 20,
                  maxWidth: 560,
                },
              ]}
            >
              <Check size={16} color={colors.blue} />
              <Text style={{ color: "#FFF", fontSize: 13, flexShrink: 1 }}>{toast}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="忽略通知"
                onPress={clearToast}
              >
                <X size={16} color="#FFF" />
              </Pressable>
            </View>
          </View>
        )}
        {threadsOpen && <ThreadsSheet onClose={() => setThreadsOpen(false)} />}
        {avatarOpen && <AvatarPanel onClose={() => setAvatarOpen(false)} />}
        {detail && (
          <Details
            key={
              detail.type === "task"
                ? detail.taskId
                : detail.type === "file"
                  ? detail.file.id
                  : detail.type === "browser"
                    ? detail.browser.id
                    : detail.type === "mail"
                      ? detail.mail.id
                      : detail.type === "review"
                        ? detail.action.id
                        : detail.type === "email"
                          ? JSON.stringify(detail.draft)
                          : detail.type === "event"
                            ? detail.event?.id || "event-new"
                            : detail.type
            }
            detail={detail}
          />
        )}
      </SafeAreaView>
    </>
  );
}
