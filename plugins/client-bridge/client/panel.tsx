import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  clientLinkSnapshot,
  targetLabel,
  type RecentTunnel,
} from "../shared/link";
import { getBridgeState, subscribeBridge, type BridgeState } from "./controller";
import {
  desktopBridgeAvailable,
  desktopBridgePlatform,
  readHostProxyStatus,
} from "./desktop";
import type { HostProxyAutoOutcome } from "./host-proxy";

const START_HELPER_BASE =
  "https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin";

function startCommand(platform: string | null): string {
  if (platform === "win32") return `irm ${START_HELPER_BASE}/start-helper.ps1 | iex`;
  return `curl -fsSL ${START_HELPER_BASE}/start-helper.sh | sh`;
}

/** 自动检查结论的文案和强调程度：只有插件自己没法把代理拉起来时才用警告色。 */
function hostProxyOutcomeNotice(outcome: HostProxyAutoOutcome): {
  text: string;
  tone: "danger" | "warning" | "muted";
} {
  switch (outcome.state) {
    case "ready":
      return { text: "自动检查：host 代理已就绪。", tone: "muted" };
    case "not-needed":
      return { text: "自动检查：daemon 在本机直连，不需要 host 代理。", tone: "muted" };
    case "waiting":
      return { text: outcome.message, tone: "muted" };
    case "unsupported":
      return { text: `插件无法自动启动 host 代理：${outcome.message}`, tone: "warning" };
    case "error":
      return { text: `自动启动 host 代理失败：${outcome.message}`, tone: "danger" };
  }
}

const pad = (value: number) => String(value).padStart(2, "0");

function formatDate(date: Date): string {
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}:${pad(date.getSeconds())}`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : formatDate(date);
}

function formatMillis(ms: number): string {
  return formatDate(new Date(ms));
}

function helperHeadline(state: BridgeState): string {
  if (state.phase === "unsupported") return "当前客户端不支持";
  if (state.phase === "waiting-helper") return "helper 未运行";
  return "helper 已就绪";
}

function helperTone(state: BridgeState): string {
  if (state.phase === "ready") return "ready";
  if (state.phase === "unsupported") return "unsupported";
  return "waiting";
}

function outcomeLabel(outcome: RecentTunnel["outcome"]): string {
  switch (outcome) {
    case "pending":
      return "等待 helper";
    case "connected":
      return "已连接";
    case "failed":
      return "失败";
  }
}

export function ClientBridgePanel({
  theme,
  layout,
  host,
  workspaceId,
  navigation,
}: PluginWorkspacePanelProps) {
  const bridge = useSyncExternalStore(subscribeBridge, getBridgeState);
  const fetchSnapshot = useRpc(clientLinkSnapshot);
  const snapshotQuery = useQuery({
    queryKey: ["client-bridge", "snapshot"],
    queryFn: () => fetchSnapshot({}),
    refetchInterval: 2_000,
    retry: false,
  });
  const hostProxyQuery = useQuery({
    queryKey: ["client-bridge", "host-proxy", host.id],
    queryFn: () => readHostProxyStatus(host.id),
    enabled: desktopBridgeAvailable(),
    refetchInterval: 2_000,
    retry: false,
  });

  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      content: {
        padding: layout.compact ? 16 : 24,
        gap: layout.compact ? 14 : 18,
      },
      group: {
        gap: layout.compact ? 10 : 14,
      },
      section: {
        gap: 6,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 16,
        fontWeight: "600" as const,
      },
      groupTitle: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
      },
      text: {
        color: theme.colors.foreground,
      },
      muted: {
        color: theme.colors.foregroundMuted,
      },
      danger: {
        color: theme.colors.statusDanger,
      },
      success: {
        color: theme.colors.statusSuccess,
      },
      warning: {
        color: theme.colors.statusWarning,
      },
      card: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 12,
        gap: 6,
      },
      code: {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 6,
        padding: 10,
        color: theme.colors.foreground,
        fontSize: 12,
      },
      rowTitle: {
        color: theme.colors.foreground,
        fontWeight: "600" as const,
      },
      button: {
        alignSelf: "flex-start" as const,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
      },
    }),
    [theme, layout.compact],
  );

  const tone = helperTone(bridge);
  // 优先用 2 秒一次的状态查询；刚自动启动、查询还没刷新时，先用自动检查拿到的端口。
  const hostProxyAuto = bridge.hostProxy;
  const hostProxyPort =
    hostProxyQuery.data?.socksPort ??
    (hostProxyAuto?.state === "ready" ? hostProxyAuto.socksPort : null);
  const hostProxyStatus = hostProxyQuery.data?.status ?? null;
  // 有端口且不在 error 就算可用：reconnecting 时主进程会在下次 SOCKS5 使用时按需重连，Paseo 自己也把它当作已准备好的分区。
  const hostProxyUsable = hostProxyPort !== null && hostProxyStatus !== "error";
  // 手动入口只在代理还不可用、且不是“本机直连不需要代理”时出现；有端口但在重连失败时不隐藏。
  const showManualHostProxyInit = !hostProxyUsable && hostProxyAuto?.state !== "not-needed";
  // 结论独立于端口显示：代理有端口时也要能看到自动检查的结果和失败原因。
  const hostProxyNotice = hostProxyAuto ? hostProxyOutcomeNotice(hostProxyAuto) : null;
  const headlineStyle =
    tone === "ready" ? styles.success : tone === "unsupported" ? styles.muted : styles.warning;
  const snapshot = snapshotQuery.data ?? null;
  // live 状态随 status 事件更新，lastInteractionAt 比轮询快照及时；没有 live client 时用快照。
  const useLive = bridge.clients.length > 0;
  const clients = useLive ? bridge.clients : (snapshot?.clients ?? []);
  const activeClientId = useLive
    ? bridge.activeClientId
    : (snapshot?.activeClientId ?? null);
  const recentTunnels = snapshot?.recentTunnels ?? [];
  const servicePath = snapshot?.servicePath ?? null;
  const localHelperId = bridge.helper?.helperId ?? null;
  const localRegistered =
    localHelperId !== null && clients.some((client) => client.clientId === localHelperId);
  const platform = desktopBridgePlatform();
  const canStartHelper = desktopBridgeAvailable();

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.section}>
        <Text style={styles.title}>Client Bridge</Text>
        <Text style={styles.muted}>
          给 daemon 插件提供到桌面客户端所在机器 tcp/pipe/unix 资源的通用字节通道。上半部分是本机
          helper 和 host 代理，下半部分是 daemon 端状态；host 代理由插件自动启动，helper
          需要手动启动。
        </Text>
      </View>

      <View style={styles.group}>
        <Text style={styles.groupTitle}>本机 helper</Text>

        <View style={styles.section}>
          <Text style={styles.rowTitle}>helper 状态</Text>
          <View style={styles.card}>
            <Text style={headlineStyle} selectable>
              {helperHeadline(bridge)}
            </Text>
            {bridge.helper ? (
              <>
                <Text style={styles.text} selectable>
                  端口 {bridge.helper.port} · PID {bridge.helper.pid} · 版本{" "}
                  {bridge.helper.version}
                </Text>
                <Text style={styles.muted} selectable>
                  启动时间 {formatTime(bridge.helper.startedAt)}
                </Text>
                <Text style={styles.muted} selectable>
                  helperId {bridge.helper.helperId}
                </Text>
              </>
            ) : null}
            {bridge.problem ? (
              <Text style={styles.danger} selectable>
                {bridge.problem}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.rowTitle}>host 代理</Text>
          <View style={styles.card}>
            <Text style={styles.text} selectable>
              {hostProxyPort ? `SOCKS5 127.0.0.1:${hostProxyPort}` : "未启动"}
            </Text>
            {hostProxyStatus ? (
              <Text style={styles.muted} selectable>
                状态：{hostProxyStatus}
              </Text>
            ) : null}
            {hostProxyQuery.data?.error ? (
              <Text style={styles.danger} selectable>
                错误：{hostProxyQuery.data.error}
              </Text>
            ) : null}
            <Text style={styles.muted}>
              远程 daemon 的 tunnel 经这个本地 SOCKS5 回连 daemon
              的 loopback；同机部署不需要。插件加载后每轮自动检查，代理没起来时会自动启动，活跃连接换了会换用新连接。
            </Text>
            {hostProxyNotice ? (
              <Text style={styles[hostProxyNotice.tone]} selectable>
                {hostProxyNotice.text}
              </Text>
            ) : null}
            {showManualHostProxyInit && navigation?.openBrowser ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开内置浏览器并初始化 host 代理"
                style={styles.button}
                onPress={() =>
                  navigation.openBrowser?.({
                    url: "https://paseo.sh/",
                    workspaceId,
                    serverId: host.id,
                  })
                }
              >
                <Text style={styles.text}>手动初始化：打开一次内置浏览器</Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        {bridge.phase !== "ready" && canStartHelper ? (
          <View style={styles.section}>
            <Text style={styles.rowTitle}>启动 helper</Text>
            <Text style={styles.muted}>
              {platform === "win32"
                ? "在桌面客户端所在机器打开 PowerShell 执行；start 在后台运行，关闭窗口不会停止 helper，需要停止时用启动脚本的 stop 动作。"
                : "在桌面客户端所在机器打开终端执行；start 在前台运行，按 Ctrl+C 停止。"}
              若设置了 PASEO_HOME，helper 和桌面应用必须使用同一个值。
            </Text>
            <Text style={styles.code} selectable>
              {startCommand(platform)}
            </Text>
          </View>
        ) : null}
      </View>

      <View style={styles.group}>
        <Text style={styles.groupTitle}>daemon 端</Text>

        <View style={styles.section}>
          <Text style={styles.rowTitle}>link service 与活跃 client</Text>
          <View style={styles.card}>
            <Text style={styles.text} selectable>
              link service：{servicePath ?? "插件 server 尚未提供"}
            </Text>
            <Text style={styles.text} selectable>
              本机 helper：
              {!bridge.helper
                ? "未运行"
                : localRegistered || bridge.subscribed
                  ? "已注册为 client"
                  : "未注册为 client"}
            </Text>
            <Text style={styles.text} selectable>
              活跃 client：
              {activeClientId
                ? `${activeClientId}${activeClientId === localHelperId ? "（本机）" : ""}`
                : "没有已注册的 client"}
            </Text>
            <Text style={styles.muted}>
              活跃 client 由 daemon 按最后一次用户交互选择；没有任何交互记录时按最后订阅。
            </Text>
          </View>
          {snapshotQuery.error ? (
            <Text style={styles.danger} selectable>
              无法读取 daemon 状态：{snapshotQuery.error.message}
            </Text>
          ) : null}
        </View>

        <View style={styles.section}>
          <Text style={styles.rowTitle}>已注册 client</Text>
          {clients.length === 0 ? (
            <Text style={styles.muted}>没有已注册的 client。</Text>
          ) : (
            clients.map((client) => (
              <View key={client.clientId} style={styles.card}>
                <Text style={styles.text} selectable>
                  {client.clientId}
                  {client.clientId === localHelperId ? " · 本机" : ""}
                  {client.clientId === activeClientId ? " · 活跃" : ""}
                </Text>
                <Text style={styles.muted} selectable>
                  平台 {client.platform} · helper 版本 {client.helperVersion}
                </Text>
                <Text style={styles.muted} selectable>
                  注册于 {formatTime(client.connectedAt)} · 最后交互{" "}
                  {client.lastInteractionAt === null
                    ? "尚无"
                    : formatMillis(client.lastInteractionAt)}
                </Text>
              </View>
            ))
          )}
        </View>

        <View style={styles.section}>
          <Text style={styles.rowTitle}>daemon 插件发起的 tunnel</Text>
          <Text style={styles.muted}>
            requestedBy 是 daemon 上发起 tunnel 的插件；clientId
            是实际执行 tunnel 的 helper。
          </Text>
          {recentTunnels.length === 0 ? (
            <Text style={styles.muted}>还没有 tunnel 记录。</Text>
          ) : (
            recentTunnels.map((tunnel) => (
              <View key={tunnel.requestId} style={styles.card}>
                <Text style={styles.text} selectable>
                  {formatTime(tunnel.startedAt)} · {tunnel.requestedBy}
                </Text>
                <Text style={styles.muted} selectable>
                  执行 client {tunnel.clientId}
                  {tunnel.clientId === localHelperId ? "（本机）" : ""} · 目标{" "}
                  {targetLabel(tunnel.target)}
                </Text>
                <Text
                  style={tunnel.outcome === "failed" ? styles.danger : styles.muted}
                  selectable
                >
                  {outcomeLabel(tunnel.outcome)}
                  {tunnel.error ? ` · ${tunnel.error}` : ""}
                </Text>
              </View>
            ))
          )}
        </View>
      </View>
    </ScrollView>
  );
}
