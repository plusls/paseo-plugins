/**
 * 自动启动 Paseo 桌面端的 host 代理（桌面端为远程 host 维护的本机 SOCKS5）。
 *
 * 为什么要读桌面端内部状态：启动 host 代理需要的连接参数 target 只存在于桌面端 renderer 的
 * host runtime store 里。Paseo 的插件 API 既不给连接配置，也没有“只凭 serverId 启动代理”的入口，
 * 所以这里直接读挂在 globalThis.__paseoHostRuntimeStore 上的单例，再调用 preload 的
 * paseoDesktop.browser.ensureHostProxy。插件 bundle 由桌面端在主世界用 eval 执行，和 app 共享同一个
 * globalThis，因此读得到。
 *
 * classifyHostProxyRouting 参考 Paseo 0.19.0 的
 * packages/app/src/desktop/browser/proxy/internal/classify.ts，但只覆盖单跳连接；
 * extractHostProxyTarget 和几个序列化函数移植自 packages/app/src/types/host-connection.ts
 * 与 packages/protocol/src 下的 daemon-endpoints.ts、ssh-transport.ts、host-target.ts。
 * 0.19.0 起单跳连接的 target 不再是 { type: "relay" | "remoteSsh" | "directTcp", ... } 对象，
 * 改成 host 连接 URI 字符串，桌面端按同一套规则解析；Paseo 改判定规则或 URI 格式时要同步。
 *
 * 这些都是内部结构而非稳定的插件 API。Paseo 改动后 maintainHostProxy 会返回 unsupported 或
 * waiting，插件只是不再自动启动，面板仍有手动打开内置浏览器的入口。
 */

type JsonRecord = Record<string, unknown>;

/**
 * 交给桌面端 ensureHostProxy 的 target。Paseo 里这个类型叫 HostTransportSpec，0.19.0 起
 * 单跳连接是 host 连接 URI 字符串；这里只生成字符串，多跳路由的 { via, serverId } 不支持。
 */
export type HostProxyTarget = string;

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

// 桌面端内部对象的形状。读到的对象都是 unknown，在这里校验一次，之后按这些接口使用。
export interface HostProxyBridge {
  getHostProxyStatus(serverId: string): Promise<unknown>;
  ensureHostProxy(input: {
    serverId: string;
    target: HostProxyTarget;
    forceReconnect?: boolean;
  }): Promise<unknown>;
  releaseHostProxy(serverId: string): Promise<unknown>;
}

export interface HostRuntimeStore {
  getHosts(): unknown;
  getSnapshot(serverId: string): unknown;
}

/** 读取桌面端内部状态的入口。生产代码在边界读 globalThis，测试注入替身，不去改写全局对象。 */
export interface HostProxyRuntime {
  readBridge(): HostProxyBridge | null;
  readStore(): HostRuntimeStore | null;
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

// 以下序列化函数移植自 Paseo 0.19.0 的 packages/protocol/src/daemon-endpoints.ts、
// ssh-transport.ts 和 host-target.ts。桌面端按同一套规则解析 target，格式必须逐字一致：
// Paseo 用 target 字符串判断连接是否变化，多拼或少拼一个默认参数都会让两边反复换线路。

const DEFAULT_SSH_DAEMON_PORT = 6767;

interface HostPortParts {
  host: string;
  port: number;
  isIpv6: boolean;
}

function validatePort(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${label} must be between 1 and 65535`);
  }
  return value;
}

/** 解析 host:port，规则与 Paseo 的 parseHostPort 一致。 */
function parseHostPort(input: string): HostPortParts {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Host is required");
  if (trimmed.startsWith("[")) {
    const match = trimmed.match(/^\[([^\]]+)\]:(\d{1,5})$/);
    if (!match) throw new Error("Invalid host:port");
    const host = match[1].trim();
    if (!host) throw new Error("Host is required");
    return { host, port: validatePort(Number(match[2]), "Invalid host:port"), isIpv6: true };
  }
  const match = trimmed.match(/^(.+):(\d{1,5})$/);
  if (!match) throw new Error("Invalid host:port");
  const host = match[1].trim();
  if (!host) throw new Error("Host is required");
  return { host, port: validatePort(Number(match[2]), "Invalid host:port"), isIpv6: false };
}

function serializeConnectionUri(parts: HostPortParts & { useTls: boolean }): string {
  const hostPart = parts.isIpv6 ? `[${parts.host}]` : parts.host;
  const url = new URL(`tcp://${hostPart}:${parts.port}`);
  if (parts.useTls) url.searchParams.set("ssl", "true");
  return url.toString();
}

function validateSshHost(host: string): string {
  const normalized = host.trim();
  if (!normalized) throw new Error("SSH host is required");
  if (/\s/u.test(normalized) || normalized.startsWith("-")) {
    throw new Error("SSH host is invalid");
  }
  return normalized;
}

function serializeSshTransportUri(input: {
  host: string;
  sshPort?: number;
  daemonPort?: number;
}): string {
  const host = validateSshHost(input.host);
  const at = host.lastIndexOf("@");
  const user = at >= 0 ? host.slice(0, at) : "";
  const hostname = (at >= 0 ? host.slice(at + 1) : host).replace(/^\[(.*)\]$/u, "$1");
  const sshPort =
    input.sshPort === undefined ? "" : `:${validatePort(input.sshPort, "SSH port")}`;
  const daemonPort =
    input.daemonPort === undefined
      ? DEFAULT_SSH_DAEMON_PORT
      : validatePort(input.daemonPort, "Daemon port");
  // 默认 daemon 端口不写进 URI，和 Paseo 的 serializeSshTransportUri 保持一致。
  const daemonOption = daemonPort === DEFAULT_SSH_DAEMON_PORT ? "" : `?daemonPort=${daemonPort}`;
  const hostPart = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `ssh://${user ? `${encodeURIComponent(user)}@` : ""}${hostPart}${sshPort}${daemonOption}`;
}

/** 443 端口的 relay 默认启用 TLS，规则与 Paseo 的 shouldUseTlsForDefaultHostedRelay 一致。 */
function shouldUseTlsForDefaultHostedRelay(endpoint: string): boolean {
  try {
    return parseHostPort(endpoint).port === 443;
  } catch {
    return false;
  }
}

function serializeRelayConnectionUri(input: {
  serverId: string;
  relayEndpoint: string;
  useTls: boolean;
  daemonPublicKeyB64: string;
  minimumSecurityMode?: "protected";
}): string {
  const url = new URL(`relay://${input.relayEndpoint}/${encodeURIComponent(input.serverId)}`);
  url.searchParams.set("key", input.daemonPublicKeyB64);
  if (input.useTls) url.searchParams.set("ssl", "true");
  if (input.minimumSecurityMode) url.searchParams.set("security", input.minimumSecurityMode);
  return url.toString();
}

/** 和 Paseo 的 extractBrowserProxyTarget 一致：把连接序列化成 host 连接 URI，拼不出来时返回 null。 */
export function extractHostProxyTarget(
  serverId: string,
  connection: JsonRecord,
): HostProxyTarget | null {
  switch (connection.type) {
    case "directTcp": {
      if (isLocalConnection(connection)) return null;
      const endpoint = readNonEmptyString(connection.endpoint);
      if (endpoint === null) return null;
      try {
        return serializeConnectionUri({
          ...parseHostPort(endpoint),
          useTls: connection.useTls === true,
        });
      } catch {
        return null;
      }
    }
    case "remoteSsh": {
      const host = readNonEmptyString(connection.host);
      if (host === null) return null;
      try {
        return serializeSshTransportUri({
          host,
          ...(typeof connection.sshPort === "number" ? { sshPort: connection.sshPort } : {}),
          ...(typeof connection.daemonPort === "number" ? { daemonPort: connection.daemonPort } : {}),
        });
      } catch {
        return null;
      }
    }
    case "relay": {
      // relayEndpoint 和 daemonPublicKeyB64 缺一不可：没有公钥就没法验证 relay 对端是目标 daemon。
      const relayEndpoint = readNonEmptyString(connection.relayEndpoint);
      const daemonPublicKeyB64 = readNonEmptyString(connection.daemonPublicKeyB64);
      if (relayEndpoint === null || daemonPublicKeyB64 === null) return null;
      try {
        return serializeRelayConnectionUri({
          serverId,
          relayEndpoint,
          useTls:
            typeof connection.useTls === "boolean"
              ? connection.useTls
              : shouldUseTlsForDefaultHostedRelay(relayEndpoint),
          daemonPublicKeyB64,
          ...(connection.minimumSecurityMode === "protected"
            ? { minimumSecurityMode: "protected" as const }
            : {}),
        });
      } catch {
        return null;
      }
    }
    default:
      return null;
  }
}

/**
 * 判定这个 host 该不该有 host 代理、以及用哪个连接启动它。规则参考 Paseo 的
 * classifyHostBrowserRouting，但只覆盖单跳连接：先看活跃连接是否本机，再看连接状态，
 * 最后取活跃连接的 target；多跳路由返回 unsupported。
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
  // 插件要求 daemon 和桌面端都是 0.19.0 以上才加载，这个条件恒成立，所以不检查。

  const matched = findActiveConnection(connections, activeConnectionId, activeConnection);
  const target = matched ? extractHostProxyTarget(serverId, matched) : null;
  // Paseo 自己也把找不到可用连接当作 host 暂时不可用。
  if (target === null) {
    return { kind: "waiting", message: "桌面端没有这个 host 当前可用的连接，连上后会自动启动 host 代理" };
  }
  return { kind: "remote", target };
}

/** 校验 preload 桥 paseoDesktop 的形状；缺任何一个 host 代理方法都当作不可用。 */
export function readHostProxyBridge(desktop: unknown): HostProxyBridge | null {
  if (!isRecord(desktop)) return null;
  const browser = desktop.browser;
  if (!isRecord(browser)) return null;
  const { getHostProxyStatus, ensureHostProxy, releaseHostProxy } = browser;
  if (
    typeof getHostProxyStatus !== "function" ||
    typeof ensureHostProxy !== "function" ||
    typeof releaseHostProxy !== "function"
  ) {
    return null;
  }
  return {
    getHostProxyStatus: (serverId) => getHostProxyStatus.call(browser, serverId) as Promise<unknown>,
    ensureHostProxy: (input) => ensureHostProxy.call(browser, input) as Promise<unknown>,
    releaseHostProxy: (serverId) => releaseHostProxy.call(browser, serverId) as Promise<unknown>,
  };
}

/** 校验 host runtime store 的形状。 */
export function readHostRuntimeStore(candidate: unknown): HostRuntimeStore | null {
  if (
    !isRecord(candidate) ||
    typeof candidate.getHosts !== "function" ||
    typeof candidate.getSnapshot !== "function"
  ) {
    return null;
  }
  return candidate as unknown as HostRuntimeStore;
}

function readSocksPort(snapshot: unknown): number | null {
  if (!isRecord(snapshot)) return null;
  const port = snapshot.socksPort;
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535
    ? port
    : null;
}

/** maintainHostProxy 不传 runtime 时用的入口：读桌面端主世界 globalThis 上的 preload 桥和 host runtime store。 */
const desktopRuntime: HostProxyRuntime = {
  readBridge: () =>
    readHostProxyBridge((globalThis as { paseoDesktop?: unknown }).paseoDesktop),
  readStore: () =>
    readHostRuntimeStore(
      (globalThis as { __paseoHostRuntimeStore?: unknown }).__paseoHostRuntimeStore,
    ),
};

/** maintainHostProxy 的可选项。生产代码不传时读 globalThis，测试注入替身。 */
export interface HostProxyCheckOptions {
  runtime?: HostProxyRuntime;
  /**
   * 插件实例停掉时触发。等到状态查询返回、正要调用 ensureHostProxy 的检查看到它就放弃：
   * host 可能已被移除，退出清理刚释放了它的代理，这时再 ensure 会重建一个没人释放的条目。
   */
  signal?: AbortSignal;
}

/** 上一轮对这个 host 的观察。 */
interface HostProxyObservation {
  connectionStatus: string;
  /** 最近一次远程判定拼出的 target，还没见过远程 target 时为 null。 */
  targetKey: string | null;
  /** 本插件实例是否已经成功调用过 ensureHostProxy，也就是桌面端条目里的 target 是否来自本实例。 */
  synced: boolean;
}

// previous 为 undefined 表示这个插件实例还没见过这个 host。
const observationsByServerId = new Map<string, HostProxyObservation>();

/**
 * 每轮轮询调用一次：host 在线且是远程 host 时，保证桌面端已经为它启动 host 代理，并跟上连接和 target 的变化；从不抛错。
 * 代理已就绪且 target 没变时只读一次状态，不会重复启动；本实例第一次见到这个 host 时例外，原因见下方 needsFirstSync。
 */
export async function maintainHostProxy(
  serverId: string,
  options: HostProxyCheckOptions = {},
): Promise<HostProxyAutoOutcome> {
  const runtime = options.runtime ?? desktopRuntime;
  const bridge = runtime.readBridge();
  if (!bridge) return { state: "unsupported", message: "当前桌面端不提供 host 代理接口" };
  const store = runtime.readStore();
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
  // host 刚添加、列表还没同步时不是错误，下一轮再看。host 被移除时 Paseo 随即停掉这个插件实例，
  // 轮询看不到那一步，释放由退出清理里的 releaseHostProxyIfHostGone 负责。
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

  // target 是序列化函数稳定生成的字符串，直接比较即可。
  const targetKey = routing.kind === "remote" ? routing.target : null;
  const previous = observationsByServerId.get(serverId);
  const synced = previous?.synced ?? false;
  // 不是远程 host 的轮次沿用它之前记下的 target：host 离线再上线、或在本机和远程之间切换后又回到同一个远程连接时，
  // 不算 target 变化。
  observationsByServerId.set(serverId, {
    connectionStatus,
    targetKey: targetKey ?? previous?.targetKey ?? null,
    synced,
  });
  const recovered = previous !== undefined && previous.connectionStatus !== "online";
  // 轮询会漏掉两次观察之间短暂的 connecting，所以 target 的变化单独按上一次的远程 target 比较，不依赖观察到状态翻转。
  const targetChanged =
    targetKey !== null &&
    previous !== undefined &&
    previous.targetKey !== null &&
    previous.targetKey !== targetKey;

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
    const currentStatus =
      isRecord(current) && typeof current.status === "string" ? current.status : null;
    // 端口已在且状态不是 error 时，listener 和按需重连都归桌面端管（reconnecting 时主进程会在下次
    // SOCKS5 使用时按条目当前的 target 重连），此时只有下面两种情况才需要主动 ensure：
    // - target 变了：把新连接交给主进程。条目里还是旧 target 时，之后的按需重连也只会用旧线路；
    //   主进程发现 target 不同会关闭旧 tunnel 并按新 target 重连
    // - host 刚恢复上线且 tunnel 不在 ready：此时没有存活的 tunnel，ensure 会立刻重建。
    //   ready 时不动它：打开过内置浏览器的 host 已由 Paseo 自己的恢复逻辑强制重连过（见 plugins/client-bridge/README.md），
    //   再强制一次会把刚恢复的 tunnel 和上面的流再断一次。真正的半开 tunnel 由 mux 心跳超时后关闭并转为
    //   reconnecting，下次使用时按需重连
    const needsRecoveryReconnect = recovered && currentStatus !== "ready";
    // 本实例还没向桌面端交过 target 时也要 ensure 一次：条目可能是上一个插件实例（reload、停用后重新启用）
    // 留下的，里面的 target 不一定还是现在选中的连接。这次不带 forceReconnect，target 没变时主进程什么都不动。
    const needsFirstSync = !synced;
    if (
      currentPort !== null &&
      currentStatus !== "error" &&
      !targetChanged &&
      !needsRecoveryReconnect &&
      !needsFirstSync
    ) {
      return { state: "ready", socksPort: currentPort };
    }
    // 读状态可能等了很久；这期间插件实例被停掉时放弃本轮，不再重建退出清理已经释放的代理。
    if (options.signal?.aborted) {
      return { state: "waiting", message: "插件实例已经停止，放弃本轮检查" };
    }
    // 已经发出的 ensure 不需要中止：它和退出清理发出的 releaseHostProxy 走同一条 IPC 通道，主进程按到达顺序处理。
    // 上游 packages/desktop/src/features/browser-proxy/internal/proxy-manager.ts 在 listen 完成后的微任务里就把 listener
    // 挂到条目上，早于下一条 IPC 消息被处理，release 一定能关掉它；建隧道的各个 await 之后也会检查条目是否已释放。
    // release 恰好落在配置会话那一步时，上游那里没有 disposed 检查，只会多一次过期的 ready 状态广播和一条过期的会话代理设置。
    const next = await bridge.ensureHostProxy({
      serverId,
      target: routing.target,
      // 只在恢复上线且 tunnel 不在 ready 时强制重连；只是 target 变了时交给主进程按 target 差异换线路，
      // 已经 ready 的 tunnel 和上面的流都不会断。
      ...(needsRecoveryReconnect ? { forceReconnect: true } : {}),
    });
    // ensure 已经返回，桌面端条目里的 target 就是这份观察记录的 target。
    const observation = observationsByServerId.get(serverId);
    if (observation) observation.synced = true;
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

/**
 * client 插件被 dispose 时调用一次，从不抛错。host 已经从桌面端 host 列表里移除时，释放它的 host 代理。
 *
 * 释放放在这里而不是 maintainHostProxy 里：Paseo 移除 host 时会卸载这个 host 的会话，同时停掉插件 client，
 * 轮询随之中止，等不到“下一轮发现 host 不见了”。
 * host 还在列表里时不释放：此时只会是插件 reload、停用或卸载，而打开过内置浏览器的 host 的代理
 * 可能正被 Paseo 自己的浏览器使用；留着它，下一个插件实例也能直接复用，不用重建 tunnel。
 * Paseo 自己只释放经它的浏览器入口启动的 host，所以只由插件启动的代理会一直留到 Paseo 退出。
 */
export async function releaseHostProxyIfHostGone(
  serverId: string,
  runtime: HostProxyRuntime = desktopRuntime,
): Promise<void> {
  const bridge = runtime.readBridge();
  const store = runtime.readStore();
  if (!bridge || !store) return;
  let hosts: unknown;
  try {
    hosts = store.getHosts();
  } catch {
    // 读不到 host 列表就判断不了 host 是否还在，按“还在”处理。
    return;
  }
  if (!Array.isArray(hosts)) return;
  if (hosts.some((host) => isRecord(host) && host.serverId === serverId)) return;
  try {
    await bridge.releaseHostProxy(serverId);
  } catch {
    // 清理路径没有可以上报的地方；释放失败时 listener 留到 Paseo 退出。
  }
}
