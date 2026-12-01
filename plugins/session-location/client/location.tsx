import type { PaseoAgent } from "@getpaseo/client";
import {
  useComposers,
  useSubscription,
  type PluginButtonContentProps,
  type PluginButtonIconProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginHostProps,
  type PluginSubscriptionHandle,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { locationSubscription, type LocationSnapshot } from "../shared/location";

const PILL_ID = "session-location";
// Paseo 给 composer pill 的 maxWidth 是 160px，扣掉图标、chevron、间距和内边距后
// 正文只剩约 90px，约合 12px 字号下的 13 个 ASCII 字符。超过后 Paseo 会从尾部硬截，
// 所以这里先用更小的预算自己截断，保证首尾都能看到。
const PILL_TEXT_UNITS = 13;

// home 目录是路径前缀的启发式判断，不查询真实的用户 home
const POSIX_HOME = /^\/(?:home|Users)\/[^/]+(?=\/|$)/;
const WINDOWS_HOME = /^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/;
// Paseo 自建 worktree 的目录是 <paseo-home>/worktrees/<8 位 base36 hash>/<slug>
const PASEO_WORKTREE = /(?:^|[\\/])worktrees[\\/][a-z0-9]{8}[\\/]([^\\/]+)(?:[\\/]|$)/;
// 外部布局通常是 <repo>/.local/worktrees/<name>
const WORKTREE_SEGMENT = /(?:^|[\\/])worktrees[\\/]([^\\/]+)(?:[\\/]|$)/;

function formatPillPath(cwdInput: string, workspaceDirectoryInput: string | null): string {
  const cwd = normalizeWindowsPath(cwdInput);
  const workspaceDirectory =
    workspaceDirectoryInput === null ? null : normalizeWindowsPath(workspaceDirectoryInput);

  // cwd 在 workspace 目录内时，前缀折叠成 ./，只显示相对路径；完整路径见 tooltip 和 popover
  if (workspaceDirectory) {
    const separator = separatorOf(workspaceDirectory);
    const cwdKey = comparisonKey(cwd);
    // cwd 就是 workspace 根时没有相对路径可显示，用 ./ 表示当前位置
    if (cwdKey === comparisonKey(workspaceDirectory)) {
      return separator === "\\" ? ".\\" : "./";
    }
    const prefix = workspaceDirectory.endsWith(separator)
      ? workspaceDirectory
      : `${workspaceDirectory}${separator}`;
    if (cwdKey.startsWith(comparisonKey(prefix))) {
      // workspace 本身就是 worktree 根时按 workspace 相对路径显示；
      // 否则 cwd 可能是 cd 进了 workspace 下的另一个 worktree，优先显示 worktree 名
      if (!worktreeNameOf(workspaceDirectory)) {
        const worktree = worktreeNameOf(cwd);
        if (worktree) return middleEllipsis(worktree, PILL_TEXT_UNITS);
      }
      return formatRelative(cwd.slice(prefix.length), separator);
    }
  }

  const worktree = worktreeNameOf(cwd);
  if (worktree) return middleEllipsis(worktree, PILL_TEXT_UNITS);
  return formatAbsolute(cwd);
}

function formatRelative(relative: string, separator: string): string {
  const prefix = separator === "\\" ? ".\\" : "./";
  const display = `${prefix}${relative}`;
  if (textUnits(display) <= PILL_TEXT_UNITS) return display;
  const segments = relative.split(/[\\/]/).filter((segment) => segment.length > 0);
  const head = `${prefix}…${separator}`;
  const available = PILL_TEXT_UNITS - textUnits(head);
  if (segments.length === 0 || available < 3) return middleEllipsis(display, PILL_TEXT_UNITS);
  return `${head}${middleEllipsis(segments[segments.length - 1], available)}`;
}

function formatAbsolute(cwd: string): string {
  const abbreviated =
    POSIX_HOME.test(cwd) || WINDOWS_HOME.test(cwd)
      ? cwd.replace(POSIX_HOME, "~").replace(WINDOWS_HOME, "~")
      : cwd;
  if (textUnits(abbreviated) <= PILL_TEXT_UNITS) return abbreviated;

  // 超长时锚定 home（或第一个路径段），省略中间，保留目录名首尾
  const separator = separatorOf(abbreviated);
  const segments = abbreviated.split(/[\\/]/).filter((segment) => segment.length > 0);
  if (segments.length === 0) return middleEllipsis(abbreviated, PILL_TEXT_UNITS);
  const head = abbreviated.startsWith("~")
    ? "~"
    : abbreviated.startsWith("/")
      ? `/${segments[0]}`
      : segments[0];
  const prefix = `${head}${separator}…${separator}`;
  const available = PILL_TEXT_UNITS - textUnits(prefix);
  if (available < 3) return middleEllipsis(abbreviated, PILL_TEXT_UNITS);
  return `${prefix}${middleEllipsis(segments[segments.length - 1], available)}`;
}

function separatorOf(path: string): string {
  return path.includes("\\") ? "\\" : "/";
}

function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

// Windows 路径大小写不敏感，分隔符也可能混用；比较前统一成反斜杠
function normalizeWindowsPath(path: string): string {
  return isWindowsPath(path) ? path.replace(/\//g, "\\") : path;
}

function comparisonKey(path: string): string {
  return isWindowsPath(path) ? path.toLowerCase() : path;
}

function worktreeNameOf(cwd: string): string | null {
  return PASEO_WORKTREE.exec(cwd)?.[1] ?? WORKTREE_SEGMENT.exec(cwd)?.[1] ?? null;
}

// 中文等全角字符按两个字宽计，避免按字符数截断后在 pill 里超宽
function textUnits(value: string): number {
  let units = 0;
  for (const char of value) units += char.codePointAt(0)! > 0x7f ? 2 : 1;
  return units;
}

function middleEllipsis(value: string, maxUnits: number): string {
  if (textUnits(value) <= maxUnits) return value;
  const chars = Array.from(value);
  let head = 0;
  let tail = chars.length - 1;
  // 省略号按 textUnits 的规则占 2 个单位，避免最终结果比预算宽
  let used = textUnits("…");
  // 交替从首尾取字符，保留两端可辨认的部分
  while (head <= tail) {
    const headUnits = textUnits(chars[head]);
    if (used + headUnits > maxUnits) break;
    used += headUnits;
    head += 1;
    if (head > tail) break;
    const tailUnits = textUnits(chars[tail]);
    if (used + tailUnits > maxUnits) break;
    used += tailUnits;
    tail -= 1;
  }
  if (head === 0) return "…";
  return `${chars.slice(0, head).join("")}…${chars.slice(tail + 1).join("")}`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

interface AgentPill {
  workspaceId: string;
  registration: PluginButtonRegistration;
}

interface FocusedPillSubscription {
  agentId: string;
  subscription: PluginSubscriptionHandle;
}

interface DirectoryRead {
  seen: Set<string>;
  touched: Set<string>;
}

/**
 * 为目录里的每个 agent 注册 composer pill，只有当前聚焦的 agent 才读取会话位置。
 * 每个位置订阅在服务端要开一份 agent 目录观察和一个 transcript watcher，
 * 给所有 agent 常驻订阅代价太高。
 * 目录按 updated_at 分页（默认 200），每次快照后翻完剩余页；读完整目录时
 * 清掉不再出现的旧注册，覆盖断线期间被归档、收不到 remove 事件的 agent。
 * 这段生命周期骨架与 plugins/context-headroom/client/headroom.tsx 的
 * contributeHeadroomPills 同源；插件编译器不允许跨插件目录导入，修改时两边同步。
 */
export function contributeLocationPills(client: PluginClientContext): () => void {
  const pills = new Map<string, AgentPill>();
  // 只挡住本轮翻页里比 remove 更早生成、却更晚返回的页；每次快照都会清空，
  // 快照本身已经反映了之前的 remove，恢复归档的 agent 会重新出现
  const removedAgentIds = new Set<string>();
  const lifetime = new AbortController();
  let focused: FocusedPillSubscription | null = null;
  // 一次目录核对期间读到的 id 和收到的实时更新；被新快照取代的核对立即停止
  let activeRead: DirectoryRead | null = null;
  let readGeneration = 0;

  const releaseFocused = () => {
    const current = focused;
    focused = null;
    if (!current) return;
    void current.subscription.release().catch((error: unknown) => {
      if (!lifetime.signal.aborted) {
        console.error(`session-location: 释放 agent ${current.agentId} 订阅失败`, error);
      }
    });
  };

  const blurAgent = (agentId: string) => {
    if (focused?.agentId !== agentId) return;
    releaseFocused();
  };

  const focusAgent = (agentId: string) => {
    if (focused?.agentId === agentId) return;
    releaseFocused();
    if (lifetime.signal.aborted || !pills.has(agentId)) return;
    try {
      const subscription = client.subscribe(
        locationSubscription,
        { agentId },
        (snapshot) => {
          pills.get(agentId)?.registration.update({
            title: `会话目录：${snapshot.cwd}`,
            label: formatPillPath(snapshot.cwd, snapshot.workspaceDirectory),
          });
        },
        {
          // 不传 signal：SDK 会给每次订阅在插件 lifetime 上挂一个到卸载才移除的 abort 监听，
          // 反复切换 agent 会越积越多；失焦和插件卸载都由 releaseFocused 负责释放。
          onClosed: ({ error }) => {
            if (!error || lifetime.signal.aborted) return;
            console.error(`session-location: agent ${agentId} 订阅关闭`, error);
            pills
              .get(agentId)
              ?.registration.update({ title: `会话目录不可用：${error.message}`, label: "不可用" });
          },
        },
      );
      const entry: FocusedPillSubscription = { agentId, subscription };
      focused = entry;
      // daemon 确认前就释放时 ready 会以 "Subscription released" 拒绝，这是正常路径
      void subscription.ready.catch((error: unknown) => {
        if (focused !== entry) return;
        const message = error instanceof Error ? error.message : String(error);
        console.error(`session-location: agent ${agentId} 订阅被拒绝`, error);
        pills
          .get(agentId)
          ?.registration.update({ title: `会话目录不可用：${message}`, label: "不可用" });
      });
    } catch (error) {
      console.error(`session-location: 订阅 agent ${agentId} 失败`, error);
      pills.get(agentId)?.registration.update({ title: "会话目录不可用", label: "不可用" });
    }
  };

  const removePill = (agentId: string) => {
    const pill = pills.get(agentId);
    if (!pill) return;
    pills.delete(agentId);
    pill.registration.remove();
    blurAgent(agentId);
  };

  /**
   * icon 只在该 agent 的 composer 上渲染；用 composer 对象引用判断它是不是当前聚焦的那一个。
   * SDK 约定 `{ focused: true }` 和 `{ agentId }` 解析到同一个 PluginComposer，host 按 composer state 缓存。
   * pill 必须保持 visible，否则 icon 不渲染，就再也没有东西能报告焦点。
   */
  const LocationPillIcon = (props: PluginButtonIconProps) => {
    const agentId = props.context === "agent" ? props.agentId : "";
    const focusedComposer = useComposers({ focused: true })[0] ?? null;
    const ownComposer = useComposers({ agentId })[0] ?? null;
    const onScreen = focusedComposer !== null && focusedComposer === ownComposer;
    useEffect(() => {
      if (onScreen) {
        focusAgent(agentId);
      } else {
        blurAgent(agentId);
      }
      // composer 卸载（关掉 tab、回到 Home）后不会再有渲染来报告失焦，这里主动释放
      return () => blurAgent(agentId);
    }, [agentId, onScreen]);
    return <Icon name="Folder" size={props.size} color={props.color} />;
  };

  const registerPill = (agent: PaseoAgent) => {
    if (lifetime.signal.aborted || !agent.workspaceId) return;
    const workspaceId = agent.workspaceId;
    const existing = pills.get(agent.id);
    if (existing?.workspaceId === workspaceId) return;
    if (existing) removePill(agent.id);

    const registration = client.addComposerPill({
      id: PILL_ID,
      workspaceId,
      agentId: agent.id,
      button: {
        title: "会话目录",
        icon: LocationPillIcon,
        label: "加载中",
        behavior: { kind: "popover", Content: LocationPopover },
      },
    });

    pills.set(agent.id, { workspaceId, registration });
  };

  const registerEntries = (agents: readonly PaseoAgent[]) => {
    for (const agent of agents) registerPill(agent);
  };

  /**
   * 从一个快照开始翻完剩余页，逐个登记目录条目；一次完整读取结束后，
   * 清掉不在目录里、读取期间也没有实时更新的药丸注册（断线期间被归档的 agent
   * 不会再有 remove 事件）。翻页期间收到的实时更新记进 touched，不参与清理。
   * 被更新的快照取代时立即停止，丢弃在途的页，登记和清理由新一轮读取负责。
   */
  const readDirectory = async (
    snapshotAgents: readonly PaseoAgent[],
    cursor: string | null,
  ): Promise<void> => {
    const generation = ++readGeneration;
    const read: DirectoryRead = {
      seen: new Set(snapshotAgents.map((agent) => agent.id)),
      touched: new Set(),
    };
    activeRead = read;
    try {
      let next = cursor;
      // 单次 agents.list 不处理传入的 signal；插件卸载后靠这个检查停止继续翻页
      while (next && !lifetime.signal.aborted) {
        const page = await client.paseo.agents.list({
          page: { limit: 200, cursor: next },
          signal: lifetime.signal,
        });
        if (generation !== readGeneration) return;
        for (const entry of page.entries) {
          read.seen.add(entry.agent.id);
          if (!removedAgentIds.has(entry.agent.id)) registerPill(entry.agent);
        }
        next = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? null) : null;
      }
      if (generation !== readGeneration || lifetime.signal.aborted) return;
      for (const agentId of [...pills.keys()]) {
        if (read.seen.has(agentId) || read.touched.has(agentId)) continue;
        removePill(agentId);
      }
    } finally {
      if (readGeneration === generation) activeRead = null;
    }
  };

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      // 先挂订阅再翻页：翻页期间新建的 agent 靠 upsert 补上。
      // snapshot 只有第一页；每次快照（包括重连）都翻完剩余页并核对注册。
      subscription.subscribe({
        snapshot: ({ entries, pageInfo }) => {
          // 快照已经反映它之前收到的所有 remove；恢复归档的 agent 会重新出现在快照或
          // 后续页里，不能再用旧的 tombstone 挡住。快照之后重放的 remove 会重新标记。
          removedAgentIds.clear();
          const agents = entries.map((entry) => entry.agent);
          registerEntries(agents);
          void readDirectory(
            agents,
            pageInfo.hasMore ? (pageInfo.nextCursor ?? null) : null,
          ).catch((error: unknown) => {
            if (!lifetime.signal.aborted) {
              console.error("session-location: 读取 agent 目录失败", error);
            }
          });
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") {
            removedAgentIds.delete(update.agent.id);
            activeRead?.touched.add(update.agent.id);
            registerPill(update.agent);
          } else {
            removedAgentIds.add(update.agentId);
            activeRead?.touched.add(update.agentId);
            removePill(update.agentId);
          }
        },
        error: (error) => {
          if (!lifetime.signal.aborted) {
            console.error("session-location: agent 列表订阅失败", error);
          }
        },
      });
    })
    .catch((error: unknown) => {
      if (!lifetime.signal.aborted) {
        console.error("session-location: 订阅 agent 列表失败", error);
      }
    });

  return () => {
    releaseFocused();
    lifetime.abort();
    for (const pill of pills.values()) pill.registration.remove();
    pills.clear();
  };
}

function AgentLocationPopover({
  theme,
  layout,
  host,
  agentId,
}: Pick<PluginHostProps, "theme" | "layout" | "host"> & { agentId: string }) {
  const [snapshot, setSnapshot] = useState<LocationSnapshot | null>(null);
  const subscription = useSubscription(locationSubscription, { agentId }, setSnapshot);
  const minWidth = layout.compact ? 220 : 280;

  const styles = useMemo(
    () => ({
      container: { gap: layout.compact ? 8 : 10, minWidth },
      header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      title: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      row: {
        flexDirection: "row" as const,
        alignItems: "baseline" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      label: { color: theme.colors.foregroundMuted, fontSize: 12 },
      value: {
        color: theme.colors.foreground,
        fontSize: 12,
        flexShrink: 1,
        textAlign: "right" as const,
      },
      path: { color: theme.colors.foreground, fontSize: 13 },
      detail: { color: theme.colors.foregroundMuted, fontSize: 12 },
      error: { color: theme.colors.statusDanger, fontSize: 12 },
    }),
    [theme, layout.compact, minWidth],
  );

  const header = (
    <View style={styles.header}>
      <Icon name="Folder" size={14} color={theme.colors.foregroundMuted} />
      <Text style={styles.title}>会话目录</Text>
    </View>
  );

  if (subscription.status === "error") {
    return (
      <View style={styles.container}>
        {header}
        <Text style={styles.error}>订阅失败</Text>
        <Text style={styles.detail}>{subscription.error.message}</Text>
      </View>
    );
  }

  if (!snapshot) {
    return (
      <View style={styles.container}>
        {header}
        <Text style={styles.detail}>加载中...</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {header}
      <View style={{ gap: 2 }}>
        <Text style={styles.label}>完整路径</Text>
        <Text style={styles.path}>{snapshot.cwd}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>来源</Text>
        <Text style={styles.value}>
          {snapshot.cwdSource === "session" ? "会话记录" : "agent 快照"}
        </Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>workspace</Text>
        <Text style={styles.value}>{snapshot.workspaceTitle ?? "未知"}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>host</Text>
        <Text style={styles.value}>{host.label}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>agent</Text>
        <Text style={styles.value}>{snapshot.agentTitle ?? "未命名"}</Text>
      </View>
      <Text style={styles.detail}>更新于 {formatTime(snapshot.observedAt)}</Text>
    </View>
  );
}

function LocationPopover(props: PluginButtonContentProps) {
  if (props.context !== "agent") return null;
  return (
    <AgentLocationPopover
      theme={props.theme}
      layout={props.layout}
      host={props.host}
      agentId={props.agentId}
    />
  );
}
