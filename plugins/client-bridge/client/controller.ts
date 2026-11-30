import type { SubscriptionEvent } from "@getpaseo/plugin";
import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import type { HostProxyAutoOutcome } from "./host-proxy";
import {
  clientLinkFail,
  clientLinkSubscription,
  clientLinkTouch,
  HELPER_PROTOCOL_VERSION,
  type ClientEntry,
  type ClientPlatform,
  type HelperReady,
} from "../shared/link";

const POLL_MS = 5_000;
const HEALTH_TIMEOUT_MS = 3_000;
const TUNNEL_POST_TIMEOUT_MS = 15_000;
const TOUCH_THROTTLE_MS = 5_000;

/** client 本地 host 代理的快照。status 为 error 时 socksPort 仍可能可用，不能因此跳过 tunnel。 */
export interface HostProxyInfo {
  socksPort: number | null;
  status: string | null;
  error: string | null;
}

/** 由 index.client.tsx 注入桌面私有桥和 fetch，controller 本身不依赖 react-native。 */
export interface ClientBridgeEnvironment {
  desktopAvailable(): boolean;
  platform(): ClientPlatform | null;
  readReady(): Promise<HelperReady | null>;
  getProblem(): string | null;
  /** client 本地 Paseo host 代理；远程 daemon 靠它的 SOCKS5 访问 daemon 的 loopback。 */
  readHostProxy(): Promise<HostProxyInfo | null>;
  /** 监听桌面端用户交互；native 返回 no-op，由 index.client.tsx 注入。 */
  subscribeActivity(onActivity: () => void): () => void;
  /**
   * 检查桌面端的 host 代理（桌面端为远程 host 维护的本机 SOCKS5），未启动且 host 在线时拉起。
   * 每轮轮询调用一次，见 client/host-proxy.ts；helper 是否就绪都要调用。实现不抛错，失败记成 error 结论。
   * signal 在插件实例停掉时触发，已经开始的检查据此放弃，不再重建退出清理随后释放的代理。
   */
  maintainHostProxy(options: { signal: AbortSignal }): Promise<HostProxyAutoOutcome>;
  fetch: typeof globalThis.fetch;
}

type ClientLinkEvent = SubscriptionEvent<typeof clientLinkSubscription>;
type TunnelEvent = Extract<ClientLinkEvent, { type: "tunnel" }>;

export type HelperStatus = Omit<HelperReady, "token">;

export interface BridgeState {
  phase: "unsupported" | "waiting-helper" | "ready";
  helper: HelperStatus | null;
  problem: string | null;
  activeClientId: string | null;
  clients: ClientEntry[];
  subscribed: boolean;
  /** 最近一轮 host 代理检查的结论；首个轮询完成前为 null。 */
  hostProxy: HostProxyAutoOutcome | null;
}

let state: BridgeState = {
  phase: "unsupported",
  helper: null,
  problem: null,
  activeClientId: null,
  clients: [],
  subscribed: false,
  hostProxy: null,
};

const listeners = new Set<() => void>();

export function getBridgeState(): BridgeState {
  return state;
}

export function subscribeBridge(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function update(patch: Partial<BridgeState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 失败上报里附上 host 代理状态，daemon 面板才能区分“代理不可用”和“目标拒绝连接”。 */
function hostProxyDetail(hostProxy: HostProxyInfo | null): string {
  if (!hostProxy) return "";
  const parts: string[] = [];
  if (hostProxy.status) parts.push(`status=${hostProxy.status}`);
  if (hostProxy.error) parts.push(`error=${hostProxy.error}`);
  return parts.length > 0 ? `（host 代理：${parts.join("，")}）` : "";
}

function publicHelper(ready: HelperReady): HelperStatus {
  // token 只用于本机 HTTP 鉴权，不能进入状态、日志和面板；helperId 用于面板标记本机。
  return {
    version: ready.version,
    port: ready.port,
    pid: ready.pid,
    helperId: ready.helperId,
    startedAt: ready.startedAt,
  };
}

function timeoutSignal(timeoutMs: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

async function checkHealth(
  env: ClientBridgeEnvironment,
  ready: HelperReady,
): Promise<string | null> {
  const { signal, done } = timeoutSignal(HEALTH_TIMEOUT_MS);
  try {
    const response = await env.fetch(`http://127.0.0.1:${ready.port}/health`, {
      headers: { Authorization: `Bearer ${ready.token}` },
      signal,
    });
    if (!response.ok) return `helper 健康检查失败：HTTP ${response.status}`;
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || (body as { ok?: unknown }).ok !== true) {
      return "helper 健康检查返回了意外内容";
    }
    return null;
  } catch (error) {
    return `无法访问 helper：${errorMessage(error)}`;
  } finally {
    done();
  }
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    try {
      const body: unknown = JSON.parse(text);
      if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
        return (body as { error: string }).error;
      }
    } catch {
      // 非 JSON 错误体按原文展示。
    }
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return "";
  }
}

export function startClientBridge(
  client: PluginClientContext,
  env: ClientBridgeEnvironment,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;
  let rerun = false;
  let currentReady: HelperReady | null = null;

  interface ActiveSubscription {
    key: string;
    clientId: string;
    live: boolean;
    release(): void;
  }
  let subscription: ActiveSubscription | null = null;
  let lastTouchAt = 0;

  /**
   * 把桌面端用户交互上报给 daemon，daemon 按最后一次交互选择活跃 client。
   * 交互事件很密集，这里按时间节流；订阅未建立时不上报，避免旧 daemon 收到无主 RPC。
   */
  function touch(): void {
    const current = subscription;
    if (!current?.live) return;
    const now = Date.now();
    if (now - lastTouchAt < TOUCH_THROTTLE_MS) return;
    lastTouchAt = now;
    void client.rpc(clientLinkTouch, { clientId: current.clientId }).catch(() => {
      // 旧版 daemon 没有这个 RPC；保持原来的订阅顺序选择即可。
    });
  }
  const stopActivity = env.subscribeActivity(touch);

  function releaseSubscription(): void {
    const current = subscription;
    subscription = null;
    if (current) {
      try {
        current.release();
      } catch {
        // 释放失败不影响后续重新订阅。
      }
    }
    if (state.subscribed) update({ subscribed: false });
  }

  function reportFailure(requestId: string, message: string): void {
    void client
      .rpc(clientLinkFail, { requestId, message: message.slice(0, 500) })
      .catch(() => {
        // helper 已经失败；上报失败只说明服务端可能已经超时清理，不需要重试。
      });
  }

  function markHelperUnavailable(reason: string, ready: HelperReady | null): void {
    // forwardTunnel 可能等了很久；这期间轮询已经换上了新的 ready 时，旧请求的失败与当前 helper 无关，
    // 不能因此释放新 helper 的订阅。
    if (currentReady !== ready) return;
    // 先释放订阅，daemon 就不会继续把新的 tunnel 推给一个已经不可达的 helper。
    releaseSubscription();
    currentReady = null;
    update({
      phase: "waiting-helper",
      helper: null,
      problem: reason,
      activeClientId: null,
      clients: [],
    });
    kick();
  }

  async function forwardTunnel(event: TunnelEvent): Promise<void> {
    const ready = currentReady;
    if (!ready) {
      reportFailure(event.requestId, "helper 未运行");
      markHelperUnavailable("helper 未运行", null);
      return;
    }
    const { signal, done } = timeoutSignal(TUNNEL_POST_TIMEOUT_MS);
    let hostProxy: HostProxyInfo | null = null;
    try {
      // host 代理只对远程 host 存在；同机部署没有它。status 为 error 时仍带上 socksPort
      // 尝试，重连中的代理可能已经可用。
      hostProxy = await env.readHostProxy().catch(() => null);
      // host 切回本机直连后，主进程里旧的代理条目还在；自动检查最近一轮判定不需要代理时，
      // 不能再让 helper 绕经那个按旧连接建的代理，直接走 loopback。
      if (state.hostProxy?.state === "not-needed") hostProxy = null;
      const response = await env.fetch(`http://127.0.0.1:${ready.port}/tunnel`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ready.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          target: event.target,
          requestedBy: event.requestedBy,
          requestId: event.requestId,
          port: event.port,
          ticket: event.ticket,
          ack: event.ack,
          socksPort: hostProxy?.socksPort ?? null,
        }),
        signal,
      });
      if (!response.ok) {
        const detail = await readErrorDetail(response);
        reportFailure(
          event.requestId,
          `helper 返回 ${response.status}${detail ? `：${detail}` : ""}${hostProxyDetail(hostProxy)}`,
        );
        // 401/403 表示 token 或 Origin 已经不对，后续请求也不会成功；502 是目标连接失败，
        // helper 本身还活着，不应因此释放订阅。
        if (response.status === 401 || response.status === 403) {
          markHelperUnavailable(`helper 拒绝了请求：HTTP ${response.status}`, ready);
        }
      }
    } catch (error) {
      reportFailure(
        event.requestId,
        `请求 helper 失败：${errorMessage(error)}${hostProxyDetail(hostProxy)}`,
      );
      markHelperUnavailable(`无法访问 helper：${errorMessage(error)}`, ready);
    } finally {
      done();
    }
  }

  function handleEvent(event: ClientLinkEvent): void {
    if (stopped) return;
    if (event.type === "status") {
      update({ activeClientId: event.activeClientId, clients: event.clients });
      return;
    }
    void forwardTunnel(event);
  }

  function subscriptionKey(ready: HelperReady): string {
    // token 只参与内存中的订阅身份比较，不进入状态、日志和面板。
    // helperId 稳定，helper 重启后仍沿用同一个 clientId。
    return [ready.helperId, ready.port, ready.pid, ready.version, ready.token].join("|");
  }

  async function ensureSubscription(ready: HelperReady): Promise<void> {
    const key = subscriptionKey(ready);
    if (subscription?.key === key && subscription.live) return;
    releaseSubscription();

    const platform = env.platform();
    if (!platform) {
      update({ problem: "无法识别桌面平台，不能注册到 daemon" });
      return;
    }
    let active: ActiveSubscription | null = null;
    let handle: PluginSubscriptionHandle;
    try {
      handle = client.subscribe(
        clientLinkSubscription,
        {
          clientId: ready.helperId,
          helperVersion: String(ready.version),
          platform,
        },
        handleEvent,
        {
          onClosed: (closed) => {
            if (stopped) return;
            // 旧订阅的关闭回调不能清掉同 key 的新订阅。
            if (!active || subscription !== active) return;
            subscription = null;
            update({
              subscribed: false,
              problem: closed.error ? `订阅断开：${closed.error.message}` : null,
            });
            // 建立失败的订阅也会先回调 onClosed、再让 handle.ready reject；那时由下面的 catch 收尾并等下一轮轮询，
            // 这里不能再 kick，否则每轮都会立刻重试，订阅一直被拒绝时就成了紧循环。
            if (active.live) kick();
          },
        },
      );
    } catch (error) {
      update({ problem: `订阅失败：${errorMessage(error)}` });
      return;
    }

    active = {
      key,
      clientId: ready.helperId,
      live: false,
      release: () => {
        void handle.release().catch(() => {
          // 订阅已经结束时 release 会失败，这里没有需要恢复的状态。
        });
      },
    };
    subscription = active;
    try {
      await handle.ready;
      if (stopped || subscription !== active) return;
      active.live = true;
      update({ subscribed: true, problem: null });
    } catch (error) {
      if (subscription === active) subscription = null;
      update({ subscribed: false, problem: `订阅失败：${errorMessage(error)}` });
      try {
        active.release();
      } catch {
        // 同上，释放失败不额外处理。
      }
    }
  }

  /**
   * host 代理的检查和 helper 无关：插件加载后第一轮轮询就要保证远程 host 的 SOCKS5 已经起来。
   * 它独立于 reconcile 的主流程：ensureHostProxy 要等桌面端把 tunnel 建好才返回（申请 ticket 和连接远端
   * 各有超时），串行等待会把 helper 的健康检查和订阅一起拖慢。同一时间只跑一个，上一轮没跑完就跳过本轮。
   */
  let hostProxyCheckRunning = false;
  let hostProxyAbort: AbortController | null = null;
  async function refreshHostProxy(): Promise<void> {
    hostProxyCheckRunning = true;
    const abort = new AbortController();
    hostProxyAbort = abort;
    const hostProxy = await env.maintainHostProxy({ signal: abort.signal });
    hostProxyCheckRunning = false;
    hostProxyAbort = null;
    // 检查可能比 stop 活得久；停掉之后不能再写共享状态，否则会覆盖下一个实例的结论。
    if (!stopped) update({ hostProxy });
  }

  async function reconcile(): Promise<void> {
    if (!env.desktopAvailable()) {
      releaseSubscription();
      currentReady = null;
      update({
        phase: "unsupported",
        helper: null,
        problem: "只在 Paseo 桌面应用中可用",
        activeClientId: null,
        clients: [],
        hostProxy: { state: "unsupported", message: "只在 Paseo 桌面应用中可用" },
      });
      return;
    }

    if (!hostProxyCheckRunning) void refreshHostProxy();

    const ready = await env.readReady();
    if (!ready) {
      releaseSubscription();
      currentReady = null;
      update({
        phase: "waiting-helper",
        helper: null,
        problem: env.getProblem() ?? "helper 未运行",
        activeClientId: null,
        clients: [],
      });
      return;
    }

    // 旧 helper 不认识 tunnel 事件里的 ack，会把 daemon 写回的 ack 当成 ssh-agent
    // 数据转发出去，必须先拒绝，不能只靠 /health。
    if (ready.version !== HELPER_PROTOCOL_VERSION) {
      const problem =
        ready.version > HELPER_PROTOCOL_VERSION
          ? `helper 协议版本 ${ready.version}，比插件支持的 ${HELPER_PROTOCOL_VERSION} 新；请更新 client-bridge 插件`
          : `helper 协议版本 ${ready.version}，插件需要 ${HELPER_PROTOCOL_VERSION}；请运行 restart 更新 helper`;
      releaseSubscription();
      currentReady = null;
      update({
        phase: "waiting-helper",
        helper: null,
        problem,
        activeClientId: null,
        clients: [],
      });
      return;
    }

    const healthProblem = await checkHealth(env, ready);
    if (healthProblem) {
      releaseSubscription();
      currentReady = null;
      update({
        phase: "waiting-helper",
        helper: null,
        problem: healthProblem,
        activeClientId: null,
        clients: [],
      });
      return;
    }

    currentReady = ready;
    update({ phase: "ready", helper: publicHelper(ready), problem: null });
    await ensureSubscription(ready);
  }

  function kick(): void {
    if (stopped) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (polling) {
      rerun = true;
      return;
    }
    void tick();
  }

  async function tick(): Promise<void> {
    if (stopped || polling) return;
    polling = true;
    try {
      await reconcile();
    } catch (error) {
      releaseSubscription();
      currentReady = null;
      update({
        phase: "waiting-helper",
        helper: null,
        problem: errorMessage(error),
        activeClientId: null,
        clients: [],
      });
    } finally {
      polling = false;
      if (!stopped) {
        if (rerun) {
          rerun = false;
          timer = setTimeout(() => void tick(), 0);
        } else {
          timer = setTimeout(() => void tick(), POLL_MS);
        }
      }
    }
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    // 还在跑的 host 代理检查看到信号就放弃，不会在退出清理释放代理之后又把它建出来。
    hostProxyAbort?.abort();
    stopActivity();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    releaseSubscription();
    currentReady = null;
  }

  update({ phase: "unsupported", helper: null, problem: null, subscribed: false, hostProxy: null });
  kick();

  return stop;
}
