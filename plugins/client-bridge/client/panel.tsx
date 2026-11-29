import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  clientLinkSnapshot,
  targetLabel,
  type ClientEntry,
  type RecentTunnel,
} from "../shared/link";
import { getBridgeState, subscribeBridge, type BridgeState } from "./controller";
import {
  desktopBridgeAvailable,
  desktopBridgePlatform,
  readHostProxyStatus,
} from "./desktop";

const START_HELPER_BASE =
  "https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin";

function startCommand(platform: string | null): string {
  if (platform === "win32") return `irm ${START_HELPER_BASE}/start-helper.ps1 | iex`;
  return `curl -fsSL ${START_HELPER_BASE}/start-helper.sh | sh`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}:${pad(date.getSeconds())}`;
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

function clientLabel(client: ClientEntry): string {
  return `${client.clientId} · ${client.platform} · helper ${client.helperVersion}`;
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
      section: {
        gap: 6,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 16,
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
  const headlineStyle =
    tone === "ready" ? styles.success : tone === "unsupported" ? styles.muted : styles.warning;
  const snapshot = snapshotQuery.data ?? null;
  const clients = snapshot?.clients ?? bridge.clients;
  const activeClientId = snapshot?.activeClientId ?? bridge.activeClientId;
  const recentTunnels = snapshot?.recentTunnels ?? [];
  const servicePath = snapshot?.servicePath ?? null;
  const platform = desktopBridgePlatform();
  const canStartHelper = desktopBridgeAvailable();

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.section}>
        <Text style={styles.title}>Client Bridge</Text>
        <Text style={styles.muted}>
          给 daemon 插件提供到桌面客户端所在机器 tcp/pipe/unix 资源的通用字节通道。其他插件通过
          daemon 本机的 link service 发起连接。helper 不随插件自动启动。
        </Text>
      </View>

      <View style={styles.section}>
        <Text style={styles.rowTitle}>helper</Text>
        <View style={styles.card}>
          <Text style={headlineStyle} selectable>
            {helperHeadline(bridge)}
          </Text>
          {bridge.helper ? (
            <>
              <Text style={styles.text} selectable>
                端口 {bridge.helper.port} · PID {bridge.helper.pid} · 版本 {bridge.helper.version}
              </Text>
              <Text style={styles.muted} selectable>
                启动时间 {formatTime(bridge.helper.startedAt)}
              </Text>
            </>
          ) : null}
          {bridge.problem ? (
            <Text style={styles.danger} selectable>
              {bridge.problem}
            </Text>
          ) : null}
          <Text style={styles.muted} selectable>
            订阅状态：{bridge.subscribed ? "已注册到 daemon" : "未注册"}
          </Text>
        </View>
      </View>

      <View style={styles.section}>
        <Text style={styles.rowTitle}>host 代理</Text>
        <View style={styles.card}>
          <Text style={styles.text} selectable>
            {hostProxyQuery.data?.socksPort
              ? `SOCKS5 127.0.0.1:${hostProxyQuery.data.socksPort}`
              : "未初始化"}
          </Text>
          {hostProxyQuery.data?.status ? (
            <Text style={styles.muted} selectable>
              状态：{hostProxyQuery.data.status}
            </Text>
          ) : null}
          {hostProxyQuery.data?.error ? (
            <Text style={styles.danger} selectable>
              错误：{hostProxyQuery.data.error}
            </Text>
          ) : null}
          <Text style={styles.muted}>
            远程 daemon 的 tunnel 经这个本地 SOCKS5 回连 daemon 的 loopback；同机部署不需要。
          </Text>
          {hostProxyQuery.data?.socksPort ? null : (
            <>
              {hostProxyQuery.data?.status ? null : (
                <Text style={styles.muted} selectable>
                  桌面端尚未为该 host 建立代理。
                </Text>
              )}
              {navigation?.openBrowser ? (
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
                  <Text style={styles.text}>打开内置浏览器初始化</Text>
                </Pressable>
              ) : null}
            </>
          )}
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

      <View style={styles.section}>
        <Text style={styles.rowTitle}>活跃 client</Text>
        <View style={styles.card}>
          <Text style={styles.text} selectable>
            {activeClientId ?? "没有已注册的 client"}
          </Text>
          <Text style={styles.muted} selectable>
            link service：{servicePath ?? "插件 server 尚未提供"}
          </Text>
        </View>
        {clients.map((client) => (
          <View key={client.clientId} style={styles.card}>
            <Text style={styles.text} selectable>
              {clientLabel(client)}
            </Text>
            <Text style={styles.muted} selectable>
              注册于 {formatTime(client.connectedAt)}
              {client.clientId === activeClientId ? " · 活跃" : ""}
            </Text>
          </View>
        ))}
      </View>

      <View style={styles.section}>
        <Text style={styles.rowTitle}>最近的 tunnel</Text>
        {snapshotQuery.error ? (
          <Text style={styles.danger} selectable>
            无法读取 daemon 状态：{snapshotQuery.error.message}
          </Text>
        ) : null}
        {recentTunnels.length === 0 ? (
          <Text style={styles.muted}>还没有 tunnel 记录。</Text>
        ) : (
          recentTunnels.map((tunnel) => (
            <View key={tunnel.requestId} style={styles.card}>
              <Text style={styles.text} selectable>
                {formatTime(tunnel.startedAt)} · {tunnel.requestedBy} ·{" "}
                {targetLabel(tunnel.target)}
              </Text>
              <Text
                style={tunnel.outcome === "failed" ? styles.danger : styles.muted}
                selectable
              >
                {outcomeLabel(tunnel.outcome)} · client {tunnel.clientId}
                {tunnel.error ? ` · ${tunnel.error}` : ""}
              </Text>
            </View>
          ))
        )}
      </View>
    </ScrollView>
  );
}
