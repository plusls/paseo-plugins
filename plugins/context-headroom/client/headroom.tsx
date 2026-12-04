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
import {
  headroomSubscription,
  type HeadroomSnapshot,
  type ThresholdInfo,
} from "../shared/headroom";

const PILL_ID = "headroom";

type ClaudeThreshold = Extract<ThresholdInfo, { kind: "claude" }>;
type DshThreshold = Extract<ThresholdInfo, { kind: "dsh" }>;
type ThresholdSnapshot = Extract<HeadroomSnapshot, { status: "threshold" }>;

function isUpperBound(snapshot: ThresholdSnapshot): boolean {
  return snapshot.threshold.kind === "claude"
    ? snapshot.usage.contextWindowMaxTokens === null
    : snapshot.threshold.outputSource === "unknown";
}

function formatInteger(value: number): string {
  const rounded = Math.round(value);
  const sign = rounded < 0 ? "-" : "";
  const digits = String(Math.abs(rounded));
  return `${sign}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

type Rounding = "nearest" | "up" | "down";

function roundValue(value: number, unit: number, rounding: Rounding): number {
  const scaled = value / unit;
  const rounded =
    rounding === "up"
      ? Math.ceil(scaled)
      : rounding === "down"
        ? Math.floor(scaled)
        : Math.round(scaled);
  return rounded * unit;
}

function formatCompact(value: number, rounding: Rounding = "nearest"): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs >= 999_500) {
    const rounded = roundValue(abs, 100_000, rounding);
    return `${sign}${(rounded / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (abs >= 1_000) {
    return `${sign}${roundValue(abs, 1_000, rounding) / 1_000}k`;
  }
  return `${sign}${roundValue(abs, 1, rounding)}`;
}

function formatPercent(value: number, rounding: Rounding = "nearest"): string {
  const scaled = value * 10;
  const rounded =
    rounding === "up"
      ? Math.ceil(scaled)
      : rounding === "down"
        ? Math.floor(scaled)
        : Math.round(scaled);
  return `${(rounded / 10).toFixed(1)}%`;
}

function formatPercentValue(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function pillLabel(snapshot: HeadroomSnapshot): string {
  switch (snapshot.status) {
    case "threshold": {
      // Claude 窗口未知或 DSH 输出预留未知时，阈值可能偏高，剩余量只是上界
      const upperBound = isUpperBound(snapshot);
      if (snapshot.remaining < 0) {
        const over = formatCompact(
          -snapshot.remaining,
          upperBound ? "down" : "nearest",
        );
        return upperBound ? `超过 ≥${over}` : `超过 ${over}`;
      }
      const remaining = formatCompact(snapshot.remaining, upperBound ? "up" : "nearest");
      const value = upperBound ? `≤${remaining}` : remaining;
      const percent = upperBound ? Math.floor(snapshot.usedPct) : Math.round(snapshot.usedPct);
      return `${percent}% · ${value}`;
    }
    case "raw":
      return `${formatCompact(snapshot.usage.contextWindowUsedTokens)} / ${formatCompact(
        snapshot.usage.contextWindowMaxTokens,
      )}`;
    case "unavailable":
      return "不可用";
    case "no_usage":
      // pill 一直可见：icon 要在 composer 上渲染才能报告焦点，Paseo 也不接受空 label
      return "无数据";
  }
}

function pillTitle(snapshot: HeadroomSnapshot): string {
  switch (snapshot.status) {
    case "threshold": {
      const notes: string[] = [];
      const upperBound = isUpperBound(snapshot);
      const percent = formatPercent(snapshot.usedPct, upperBound ? "down" : "nearest");
      if (
        snapshot.threshold.kind === "claude" &&
        snapshot.usage.contextWindowMaxTokens === null
      ) {
        notes.push("窗口未知，阈值按自动压缩窗口计算，可能高于按模型窗口截断的值");
      }
      if (
        snapshot.threshold.kind === "dsh" &&
        snapshot.threshold.outputSource === "unknown"
      ) {
        notes.push("DSH 输出预留未知，阈值按 0 计算，只是上界");
      }
      const note = notes.length === 0 ? "" : `；${notes.join("；")}`;
      if (snapshot.remaining < 0) {
        return `上下文余量：已用 ${percent}，已超过压缩阈值 ${upperBound ? "至少 " : ""}${formatInteger(
          -snapshot.remaining,
        )} tokens${note}`;
      }
      return `上下文余量：已用 ${percent}，剩余 ${formatInteger(
        snapshot.remaining,
      )} tokens${note}`;
    }
    case "raw":
      return `上下文余量：原始窗口已用 ${formatPercent(snapshot.usedPct)}，压缩阈值未知`;
    case "unavailable":
      return `上下文余量不可用：${snapshot.error}`;
    case "no_usage":
      return "上下文余量不可用：暂无 usage 数据";
  }
}

function autoSourceLabel(threshold: ClaudeThreshold): string {
  if (threshold.autoSource === "settings") {
    return `CLAUDE_CODE_AUTO_COMPACT_WINDOW=${formatInteger(
      threshold.autoWindow,
    )}（${threshold.autoFile}）`;
  }
  return `context window=${formatInteger(threshold.autoWindow)}`;
}

function pctSourceLabel(threshold: ClaudeThreshold): string {
  if (threshold.pctSource === "settings") {
    return `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${formatPercentValue(threshold.pct)}%（${
      threshold.pctFile
    }）`;
  }
  return `${formatPercentValue(threshold.pct)}%（默认）`;
}

function dshRatioSourceLabel(threshold: DshThreshold): string {
  return threshold.ratioSource === "settings" && threshold.ratioFile !== null
    ? `${formatPercentValue(threshold.ratio * 100)}%（${threshold.ratioFile}）`
    : `${formatPercentValue(threshold.ratio * 100)}%（DSH 默认）`;
}

function dshHeadroomSourceLabel(threshold: DshThreshold): string {
  return threshold.headroomSource === "settings" && threshold.headroomFile !== null
    ? `${formatInteger(threshold.headroomTokens)}（${threshold.headroomFile}）`
    : `${formatInteger(threshold.headroomTokens)}（DSH 默认）`;
}

function dshOutputSourceLabel(threshold: DshThreshold): string {
  if (threshold.outputSource === "settings" && threshold.outputFile !== null) {
    return `${formatInteger(threshold.outputTokens)}（${threshold.outputFile}）`;
  }
  if (threshold.outputSource === "adapter-default") {
    return `${formatInteger(threshold.outputTokens)}（DSH 适配器默认）`;
  }
  return "未知（按 0 计算，阈值是上限）";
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
 * 为目录里的每个 agent 注册 composer pill，只有当前聚焦的 agent 才订阅 usage。
 * 目录按 updated_at 分页（默认 200），每次快照后翻完剩余页；读完整目录时
 * 清掉不再出现的旧注册，覆盖断线期间被归档、收不到 remove 事件的 agent。
 * 这段生命周期骨架与 plugins/session-location/client/location.tsx 的
 * contributeLocationPills 同源；插件编译器不允许跨插件目录导入，修改时两边同步。
 */
export function contributeHeadroomPills(client: PluginClientContext): () => void {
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
        console.error(`context-headroom: 释放 agent ${current.agentId} 订阅失败`, error);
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
        headroomSubscription,
        { agentId },
        (snapshot) => {
          pills.get(agentId)?.registration.update({
            title: pillTitle(snapshot),
            label: pillLabel(snapshot),
          });
        },
        {
          // 不传 signal：SDK 会给每次订阅在插件 lifetime 上挂一个到卸载才移除的 abort 监听，
          // 反复切换 agent 会越积越多；失焦和插件卸载都由 releaseFocused 负责释放。
          onClosed: ({ error }) => {
            if (!error || lifetime.signal.aborted) return;
            console.error(`context-headroom: agent ${agentId} 订阅关闭`, error);
            pills
              .get(agentId)
              ?.registration.update({ title: `上下文余量不可用：${error.message}`, label: "不可用" });
          },
        },
      );
      const entry: FocusedPillSubscription = { agentId, subscription };
      focused = entry;
      // daemon 确认前就释放时 ready 会以 "Subscription released" 拒绝，这是正常路径
      void subscription.ready.catch((error: unknown) => {
        if (focused !== entry) return;
        const message = error instanceof Error ? error.message : String(error);
        console.error(`context-headroom: agent ${agentId} 订阅启动失败`, error);
        pills
          .get(agentId)
          ?.registration.update({ title: `上下文余量不可用：${message}`, label: "不可用" });
      });
    } catch (error) {
      console.error(`context-headroom: 订阅 agent ${agentId} 失败`, error);
      pills.get(agentId)?.registration.update({ title: "上下文余量不可用", label: "不可用" });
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
  const HeadroomPillIcon = (props: PluginButtonIconProps) => {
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
    return <Icon name="Gauge" size={props.size} color={props.color} />;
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
        title: "上下文余量",
        icon: HeadroomPillIcon,
        label: "加载中",
        behavior: { kind: "popover", Content: HeadroomPopover },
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
              console.error("context-headroom: 读取 agent 目录失败", error);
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
            console.error("context-headroom: agent 列表订阅失败", error);
          }
        },
      });
    })
    .catch((error: unknown) => {
      if (!lifetime.signal.aborted) {
        console.error("context-headroom: 订阅 agent 列表失败", error);
      }
    });

  return () => {
    releaseFocused();
    lifetime.abort();
    for (const pill of pills.values()) pill.registration.remove();
    pills.clear();
  };
}

function Meter({
  percent,
  width,
  theme,
}: {
  percent: number;
  width: number;
  theme: PluginHostProps["theme"];
}) {
  const clamped = Math.min(100, Math.max(0, percent));
  const color = percent > 100 ? theme.colors.statusDanger : theme.colors.accent;
  return (
    <View
      style={{
        width,
        height: 6,
        borderRadius: 3,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          width: (clamped / 100) * width,
          height: "100%",
          backgroundColor: color,
        }}
      />
    </View>
  );
}

function AgentHeadroomPopover({
  theme,
  layout,
  agentId,
}: Pick<PluginHostProps, "theme" | "layout"> & { agentId: string }) {
  const [snapshot, setSnapshot] = useState<HeadroomSnapshot | null>(null);
  const subscription = useSubscription(headroomSubscription, { agentId }, setSnapshot);
  const meterWidth = layout.compact ? 200 : 240;

  const styles = useMemo(
    () => ({
      container: { gap: layout.compact ? 8 : 10, minWidth: meterWidth },
      header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      title: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      row: {
        flexDirection: "row" as const,
        alignItems: "baseline" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      amount: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
        fontVariant: ["tabular-nums" as const],
      },
      detail: { color: theme.colors.foregroundMuted, fontSize: 12 },
      error: { color: theme.colors.statusDanger, fontSize: 12 },
      warning: { color: theme.colors.statusWarning, fontSize: 12 },
    }),
    [theme, layout.compact, meterWidth],
  );

  const header = (
    <View style={styles.header}>
      <Icon name="Gauge" size={14} color={theme.colors.foregroundMuted} />
      <Text style={styles.title}>上下文余量</Text>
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

  if (snapshot.status === "no_usage") {
    return (
      <View style={styles.container}>
        {header}
        <Text style={styles.detail}>当前 agent 暂无 usage 数据</Text>
      </View>
    );
  }

  if (snapshot.status === "unavailable") {
    return (
      <View style={styles.container}>
        {header}
        <Text style={styles.error}>上下文余量不可用</Text>
        <Text style={styles.detail}>{snapshot.error}</Text>
        {snapshot.usage?.contextWindowUsedTokens !== null &&
        snapshot.usage?.contextWindowUsedTokens !== undefined ? (
          <Text style={styles.detail}>
            原始已用 {formatInteger(snapshot.usage.contextWindowUsedTokens)} tokens
          </Text>
        ) : null}
        {snapshot.usage?.contextWindowMaxTokens !== null &&
        snapshot.usage?.contextWindowMaxTokens !== undefined ? (
          <Text style={styles.detail}>
            窗口 {formatInteger(snapshot.usage.contextWindowMaxTokens)} tokens
          </Text>
        ) : null}
        <Text style={styles.detail}>provider {snapshot.provider}</Text>
        <Text style={styles.detail}>更新于 {formatTime(snapshot.observedAt)}</Text>
      </View>
    );
  }

  if (snapshot.status === "raw") {
    return (
      <View style={styles.container}>
        {header}
        <View style={styles.row}>
          <Text style={styles.amount}>
            {formatInteger(snapshot.usage.contextWindowUsedTokens)} /{" "}
            {formatInteger(snapshot.usage.contextWindowMaxTokens)}
          </Text>
          <Text style={styles.detail}>{formatPercent(snapshot.usedPct)}</Text>
        </View>
        <Meter percent={snapshot.usedPct} width={meterWidth} theme={theme} />
        {snapshot.remaining < 0 ? (
          <Text style={styles.error}>
            已超过 context window {formatInteger(-snapshot.remaining)} tokens
          </Text>
        ) : (
          <Text style={styles.detail}>
            距窗口上限 {formatInteger(snapshot.remaining)} tokens
          </Text>
        )}
        <Text style={styles.warning}>
          压缩阈值未知：当前只支持 Claude Code 和 DSH provider
        </Text>
        <Text style={styles.detail}>provider {snapshot.provider}</Text>
        <Text style={styles.detail}>更新于 {formatTime(snapshot.observedAt)}</Text>
      </View>
    );
  }

  const threshold = snapshot.threshold;
  const windowTokens = snapshot.usage.contextWindowMaxTokens;
  const upperBound = isUpperBound(snapshot);

  return (
    <View style={styles.container}>
      {header}
      <View style={styles.row}>
        <Text style={styles.amount}>
          {formatInteger(snapshot.used)} / {formatInteger(threshold.value)}
        </Text>
        <Text style={styles.detail}>
          {formatPercent(snapshot.usedPct, upperBound ? "down" : "nearest")}
        </Text>
      </View>
      <Meter percent={snapshot.usedPct} width={meterWidth} theme={theme} />
      {snapshot.remaining < 0 ? (
        <Text style={styles.error}>
          已超过压缩阈值 {upperBound ? "至少 " : ""}
          {formatInteger(-snapshot.remaining)} tokens
        </Text>
      ) : (
        <Text style={styles.detail}>
          剩余{upperBound ? " ≤" : " "}
          {formatInteger(snapshot.remaining)} tokens
        </Text>
      )}
      {threshold.kind === "dsh" && threshold.contextWindowSource === "profile" ? (
        <Text style={styles.detail}>
          窗口 {formatInteger(threshold.contextWindow)} tokens（DSH 配置）
        </Text>
      ) : windowTokens === null ? (
        <Text style={styles.detail}>窗口未知：Paseo 尚未报告 context window</Text>
      ) : (
        <Text style={styles.detail}>
          窗口 {formatInteger(windowTokens)} tokens
        </Text>
      )}
      {threshold.kind === "claude" ? (
        <>
          {windowTokens === null ? (
            <Text style={styles.detail}>
              阈值 {formatInteger(threshold.value)} = floor(自动压缩窗口{" "}
              {formatInteger(threshold.autoWindow)} ×{" "}
              {formatPercentValue(threshold.pct)}%)
            </Text>
          ) : (
            <Text style={styles.detail}>
              阈值 {formatInteger(threshold.value)} = floor(min(
              {formatInteger(threshold.autoWindow)},{" "}
              {formatInteger(windowTokens)}) ×{" "}
              {formatPercentValue(threshold.pct)}%)
            </Text>
          )}
          <Text style={styles.detail}>窗口来源：{autoSourceLabel(threshold)}</Text>
          <Text style={styles.detail}>百分比：{pctSourceLabel(threshold)}</Text>
        </>
      ) : (
        <>
          <Text style={styles.detail}>
            阈值 {formatInteger(threshold.value)} = floor(min(
            {formatInteger(threshold.contextWindow)} ×{" "}
            {formatPercentValue(threshold.ratio * 100)}%,{" "}
            {formatInteger(threshold.contextWindow)} -{" "}
            {formatInteger(threshold.outputTokens)} -{" "}
            {formatInteger(threshold.headroomTokens)}))
          </Text>
          <Text style={styles.detail}>
            压缩比例：{dshRatioSourceLabel(threshold)}
          </Text>
          <Text style={styles.detail}>
            输出预留：{dshOutputSourceLabel(threshold)}
          </Text>
          <Text style={styles.detail}>
            压缩余量：{dshHeadroomSourceLabel(threshold)}
          </Text>
          {threshold.modelPolicy !== null ? (
            <Text style={styles.detail}>模型策略：{threshold.modelPolicy}</Text>
          ) : null}
        </>
      )}
      {snapshot.includesOutput ? (
        <Text style={styles.warning}>已用 token 包含输出（未能精确扣除）</Text>
      ) : null}
      <Text style={styles.detail}>provider {snapshot.provider}</Text>
      <Text style={styles.detail}>更新于 {formatTime(snapshot.observedAt)}</Text>
    </View>
  );
}

function HeadroomPopover(props: PluginButtonContentProps) {
  if (props.context !== "agent") return null;
  return (
    <AgentHeadroomPopover
      theme={props.theme}
      layout={props.layout}
      agentId={props.agentId}
    />
  );
}
