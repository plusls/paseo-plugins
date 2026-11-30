/**
 * 自动启动 Paseo 桌面端的 host 代理（桌面端为远程 host 维护的本机 SOCKS5）。
 *
 * 为什么要读桌面端内部状态：启动 host 代理需要的连接参数 target 只存在于桌面端 renderer 的
 * host runtime store 里。Paseo 的插件 API 既不给连接配置，也没有“只凭 serverId 启动代理”的入口，
 * 所以这里直接读挂在 globalThis.__paseoHostRuntimeStore 上的单例，再调用 preload 的
 * paseoDesktop.browser.ensureHostProxy。插件 bundle 由桌面端在主世界用 eval 执行，和 app 共享同一个
 * globalThis，因此读得到。
 *
 * classifyHostProxyRouting 和 extractHostProxyTarget 移植自 Paseo 的
 * packages/app/src/desktop/browser/proxy/internal/classify.ts，Paseo 改判定规则时要同步。
 *
 * 这些都是内部结构而非稳定的插件 API。Paseo 改动后 maintainHostProxy 会返回 unsupported 或
 * waiting，插件只是不再自动启动，面板仍有手动打开内置浏览器的入口。
 */

type JsonRecord = Record<string, unknown>;

/** 交给桌面端 ensureHostProxy 的连接参数，字段与 Paseo 的 DesktopBrowserProxyTarget 一致。 */
export type HostProxyTarget =
  | { type: "directTcp"; endpoint: string; useTls?: boolean }
  | { type: "remoteSsh"; host: string; sshPort?: number; daemonPort?: number }
  | {
      type: "relay";
      serverId: string;
      relayEndpoint: string;
      useTls?: boolean;
      daemonPublicKeyB64: string;
      minimumSecurityMode?: "protected";
    };

/** 对本机 host 当前连接的路由判定，含义与 Paseo 的 HostBrowserRouting 一致。 */
export type HostProxyRouting =
  | { kind: "local" }
  | { kind: "waiting"; message: string }
  | { kind: "unsupported"; message: string }
  | { kind: "remote"; target: HostProxyTarget };

/** 每轮检查的结论；controller 存进状态，面板按 state 展示。 */
export type HostProxyAutoOutcome =
  | { state: "ready"; socksPort: number }
  | { state: "not-needed" }
  | { state: "waiting"; message: string }
  | { state: "unsupported"; message: string }
  | { state: "error"; message: string };

export interface HostProxyClassifyInput {
  serverId: string;
  connections: readonly JsonRecord[];
  activeConnection: JsonRecord | null;
  activeConnectionId: string | null;
  connectionStatus: string;
}

interface HostProxyBridge {
  getHostProxyStatus(serverId: string): Promise<unknown>;
  ensureHostProxy(input: {
    serverId: string;
    target: HostProxyTarget;
    forceReconnect?: boolean;
  }): Promise<unknown>;
}

interface HostRuntimeStore {
  getHosts(): unknown;
  getSnapshot(serverId: string): unknown;
}

const LOOPBACK_V4_PATTERN = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ROUTED_UNSUPPORTED = "多跳路由的 host 不支持 host 代理";
const STORE_MISSING = "没有找到 Paseo 的 host runtime store，无法自动启动 host 代理";
const STORE_SHAPE_MISMATCH = "Paseo 的 host runtime store 结构和预期不一致，无法自动启动 host 代理";

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 取 endpoint 的 host 部分；不带方括号的裸 IPv6 无法可靠切分，按解析失败处理。 */
function endpointHost(endpoint: unknown): string | null {
  if (typeof endpoint !== "string") return null;
  const value = endpoint.trim();
  if (value.length === 0) return null;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 1 ? value.slice(1, end) : null;
  }
  const colon = value.lastIndexOf(":");
  if (colon === -1) return value;
  return value.indexOf(":") === colon ? value.slice(0, colon) : null;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized.length === 0) return false;
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    LOOPBACK_V4_PATTERN.test(normalized)
  );
}

/** directSocket/directPipe，或 endpoint 是 loopback 的 directTcp，说明 daemon 就在桌面端本机，不需要 host 代理。 */
function isLocalConnection(connection: JsonRecord): boolean {
  if (connection.type === "directSocket" || connection.type === "directPipe") return true;
  if (connection.type !== "directTcp") return false;
  const host = endpointHost(connection.endpoint);
  return host !== null && isLoopbackHost(host);
}

/** 和 Paseo 的 findMatchingHostConnection 一致：优先按 id 匹配，其次按类型和 endpoint 匹配。 */
function findActiveConnection(
  connections: readonly JsonRecord[],
  activeConnectionId: string | null,
  activeConnection: JsonRecord | null,
): JsonRecord | null {
  if (activeConnectionId) {
    const byId = connections.find((connection) => connection.id === activeConnectionId);
    if (byId) return byId;
  }
  if (!activeConnection) return null;
  return (
    connections.find((connection) => {
      if (connection.type !== activeConnection.type) return false;
      switch (connection.type) {
        case "directTcp":
          return connection.endpoint === activeConnection.endpoint;
        case "remoteSsh":
          return connection.host === activeConnection.endpoint;
        case "relay":
          return connection.relayEndpoint === activeConnection.endpoint;
        case "routed":
          return connection.originServerId === activeConnection.endpoint;
        default:
          return true;
      }
    }) ?? null
  );
}

/** 和 Paseo 的 extractBrowserProxyTarget 一致；loopback directTcp 和 routed 等类型返回 null。 */
export function extractHostProxyTarget(
  serverId: string,
  connection: JsonRecord,
): HostProxyTarget | null {
  switch (connection.type) {
    case "directTcp": {
      if (isLocalConnection(connection)) return null;
      const endpoint = readNonEmptyString(connection.endpoint);
      if (endpoint === null) return null;
      return {
        type: "directTcp",
        endpoint,
        ...(typeof connection.useTls === "boolean" ? { useTls: connection.useTls } : {}),
      };
    }
    case "remoteSsh": {
      const host = readNonEmptyString(connection.host);
      if (host === null) return null;
      return {
        type: "remoteSsh",
        host,
        ...(typeof connection.sshPort === "number" ? { sshPort: connection.sshPort } : {}),
        ...(typeof connection.daemonPort === "number" ? { daemonPort: connection.daemonPort } : {}),
      };
    }
    case "relay": {
      // relayEndpoint 和 daemonPublicKeyB64 缺一不可：没有公钥就没法验证 relay 对端是目标 daemon。
      const relayEndpoint = readNonEmptyString(connection.relayEndpoint);
      const daemonPublicKeyB64 = readNonEmptyString(connection.daemonPublicKeyB64);
      if (relayEndpoint === null || daemonPublicKeyB64 === null) return null;
      return {
        type: "relay",
        serverId,
        relayEndpoint,
        ...(typeof connection.useTls === "boolean" ? { useTls: connection.useTls } : {}),
        daemonPublicKeyB64,
        ...(connection.minimumSecurityMode === "protected"
          ? { minimumSecurityMode: "protected" as const }
          : {}),
      };
    }
    default:
      return null;
  }
}

/**
 * 判定这个 host 该不该有 host 代理、以及用哪个连接启动它。规则逐条对应 Paseo 的
 * classifyHostBrowserRouting：先看活跃连接是否本机，再看连接状态，最后取活跃连接的 target。
 */
export function classifyHostProxyRouting(input: HostProxyClassifyInput): HostProxyRouting {
  const { serverId, connections, activeConnection, activeConnectionId, connectionStatus } = input;

  if (activeConnection) {
    if (isLocalConnection(activeConnection)) return { kind: "local" };
    if (activeConnection.type === "routed") return { kind: "unsupported", message: ROUTED_UNSUPPORTED };
  } else if (connections.length === 0 || connections.some(isLocalConnection)) {
    // 还没有活跃连接时按保存的连接定义判断本机 host，避免远程 host 在连接建立前被误判为本机。
    return { kind: "local" };
  } else if (connections.every((connection) => connection.type === "routed")) {
    return { kind: "unsupported", message: ROUTED_UNSUPPORTED };
  }

  if (connectionStatus === "connecting" || connectionStatus === "idle") {
    return { kind: "waiting", message: "host 正在连接，连上后会自动启动 host 代理" };
  }
  if (connectionStatus !== "online") {
    return { kind: "waiting", message: "host 未在线，上线后会自动启动 host 代理" };
  }
  // Paseo 在这里还要求 daemon 声明 features.networkTunnel（v0.18.0 起才有），否则不启动代理。
  // 插件要求 daemon 和桌面端都是 0.18.0 以上才加载，这个条件恒成立，所以不检查。

  const matched = findActiveConnection(connections, activeConnectionId, activeConnection);
  const target = matched ? extractHostProxyTarget(serverId, matched) : null;
  // Paseo 自己也把找不到可用连接当作 host 暂时不可用。
  if (target === null) {
    return { kind: "waiting", message: "桌面端没有这个 host 当前可用的连接，连上后会自动启动 host 代理" };
  }
  return { kind: "remote", target };
}

function readBrowserProxyBridge(): HostProxyBridge | null {
  const desktop: unknown = (globalThis as { paseoDesktop?: unknown }).paseoDesktop;
  if (!isRecord(desktop)) return null;
  const browser = desktop.browser;
  if (!isRecord(browser)) return null;
  const { getHostProxyStatus, ensureHostProxy } = browser;
  if (typeof getHostProxyStatus !== "function" || typeof ensureHostProxy !== "function") return null;
  return {
    getHostProxyStatus: (serverId) => getHostProxyStatus.call(browser, serverId) as Promise<unknown>,
    ensureHostProxy: (input) => ensureHostProxy.call(browser, input) as Promise<unknown>,
  };
}

function readHostRuntimeStore(): HostRuntimeStore | null {
  const store: unknown = (globalThis as { __paseoHostRuntimeStore?: unknown })
    .__paseoHostRuntimeStore;
  if (
    !isRecord(store) ||
    typeof store.getHosts !== "function" ||
    typeof store.getSnapshot !== "function"
  ) {
    return null;
  }
  return store as unknown as HostRuntimeStore;
}

function readSocksPort(snapshot: unknown): number | null {
  if (!isRecord(snapshot)) return null;
  const port = snapshot.socksPort;
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535
    ? port
    : null;
}

// 上一轮看到的连接状态，用来在 host 从非 online 回到 online 时触发 forceReconnect。
const lastConnectionStatusByServerId = new Map<string, string>();

/**
 * 每轮轮询调用一次：host 在线且是远程 host 时，保证桌面端已经为它启动 host 代理；从不抛错。
 * 代理已就绪时只读一次状态，不会重复启动。
 */
export async function maintainHostProxy(serverId: string): Promise<HostProxyAutoOutcome> {
  const bridge = readBrowserProxyBridge();
  if (!bridge) return { state: "unsupported", message: "当前桌面端不提供 host 代理接口" };
  const store = readHostRuntimeStore();
  if (!store) return { state: "unsupported", message: STORE_MISSING };

  let hosts: unknown;
  let rawSnapshot: unknown;
  try {
    hosts = store.getHosts();
    rawSnapshot = store.getSnapshot(serverId);
  } catch (error) {
    return { state: "unsupported", message: `读取桌面端 host 状态失败：${errorMessage(error)}` };
  }
  if (!Array.isArray(hosts)) return { state: "unsupported", message: STORE_SHAPE_MISMATCH };
  const host = hosts.find(
    (candidate): candidate is JsonRecord =>
      isRecord(candidate) && candidate.serverId === serverId,
  );
  // host 刚添加、列表还没同步时不是错误，下一轮再看。
  if (!host) return { state: "waiting", message: "桌面端还没有这个 host，稍后重试" };
  if (!Array.isArray(host.connections)) return { state: "unsupported", message: STORE_SHAPE_MISMATCH };
  const snapshot = isRecord(rawSnapshot) ? rawSnapshot : null;
  if (snapshot && typeof snapshot.connectionStatus !== "string") {
    return { state: "unsupported", message: STORE_SHAPE_MISMATCH };
  }
  const activeConnection = snapshot?.activeConnection ?? null;
  if (activeConnection !== null && !isRecord(activeConnection)) {
    return { state: "unsupported", message: STORE_SHAPE_MISMATCH };
  }

  const connectionStatus = snapshot ? (snapshot.connectionStatus as string) : "offline";
  const routing = classifyHostProxyRouting({
    serverId,
    connections: host.connections.filter(isRecord),
    activeConnection,
    activeConnectionId:
      typeof snapshot?.activeConnectionId === "string" ? snapshot.activeConnectionId : null,
    connectionStatus,
  });

  // 和 Paseo renderer 的 browser proxy bridge 一样记下每轮看到的连接状态：
  // host 从非 online 回到 online 的那一轮带 forceReconnect，替换可能已经半开的 tunnel。
  const previousStatus = lastConnectionStatusByServerId.get(serverId);
  lastConnectionStatusByServerId.set(serverId, connectionStatus);
  const recovered = previousStatus !== undefined && previousStatus !== "online";

  switch (routing.kind) {
    case "local":
      return { state: "not-needed" };
    case "waiting":
      return { state: "waiting", message: routing.message };
    case "unsupported":
      return { state: "unsupported", message: routing.message };
    case "remote":
      break;
  }

  try {
    const current = await bridge.getHostProxyStatus(serverId);
    const currentPort = readSocksPort(current);
    // 端口已在且状态不是 error 时，listener 和重连都归桌面端管，这里不再重复 ensure；
    // 例外是 host 刚恢复上线，需要主动替换可能半开的 tunnel。createNetworkTunnelTicket
    // 在旧 daemon 上会失败，ensure 会以 error 状态返回，同样落到下面的重试路径。
    if (currentPort !== null && isRecord(current) && current.status !== "error" && !recovered) {
      return { state: "ready", socksPort: currentPort };
    }
    const next = await bridge.ensureHostProxy({
      serverId,
      target: routing.target,
      ...(recovered ? { forceReconnect: true } : {}),
    });
    const nextPort = readSocksPort(next);
    if (nextPort !== null && isRecord(next) && next.status === "ready") {
      return { state: "ready", socksPort: nextPort };
    }
    const reason = isRecord(next)
      ? (readNonEmptyString(next.error) ??
        `状态为 ${typeof next.status === "string" ? next.status : "未知"}`)
      : "桌面端返回了意外的结果";
    return { state: "error", message: reason };
  } catch (error) {
    return { state: "error", message: errorMessage(error) };
  }
}
