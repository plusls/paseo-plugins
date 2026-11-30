import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { SubscriptionEvent } from "@getpaseo/plugin";
import type {
  PluginServerContext,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";
import {
  clientLinkFail,
  clientLinkSnapshot,
  clientLinkSubscription,
  clientLinkTouch,
  type ClientEntry,
  type ClientTarget,
  type RecentTunnel,
} from "../shared/link";

type ClientLinkEvent = SubscriptionEvent<typeof clientLinkSubscription>;

// 本机 helper 正常几十毫秒就能完成配对，但远程 helper 要经桌面端的 host 代理回连：
// Paseo 的 socket owner 校验单次最长 3 秒，helper 自己的各阶段超时是 5 秒。3 秒会让
// daemon 在 helper 返回真实错误之前先超时，面板只能看到“等待 helper 连接超时”。
// 10 秒覆盖常见慢路径，同时短于客户端 15 秒的 POST 总超时；更慢的失败会走
// client-link.fail 的迟到上报，把真实错误补进审计。
const TUNNEL_TIMEOUT_MS = 10_000;
const RECENT_TUNNEL_LIMIT = 20;
const TICKET_BYTES = 32;
const ACK_BYTES = 32;
const HELPER_CONFIRM_BYTES = 1;
// helper 在 ack 校验通过且目标仍存活后写这个字节；含在 helper 单独编译的代码里。
const HELPER_CONFIRM_BYTE = 0x01;

interface Subscriber {
  entry: ClientEntry;
  // 没有任何交互记录时，订阅顺序决定活跃 client；有交互记录后以交互时间为准。
  sequence: number;
  signal: AbortSignal;
  push: PluginSubscriptionContext<ClientLinkEvent>["push"];
}

interface PendingTunnel {
  requestId: string;
  ticket: string;
  ticketBytes: Buffer;
  ackBytes: Buffer;
  target: ClientTarget;
  clientId: string;
  requestedBy: string;
  audit: RecentTunnel;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  abortCleanup: (() => void) | null;
  resolveRaw(socket: Socket): void;
  rejectRaw(error: Error): void;
}

export interface ClientLinkConnectOptions {
  signal?: AbortSignal;
  clientId?: string;
  requestedBy?: string;
}

export interface ClientLink {
  /** 通过当前活跃 client 的 helper 建立到 target 的原始字节通道。 */
  connect(target: ClientTarget, options?: ClientLinkConnectOptions): Promise<Socket>;
  /** 当前按最后交互选出的活跃 client；没有已注册 client 时为 null。 */
  activeClientId(): string | null;
  setServicePath(path: string | null): void;
  close(): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createClientLink(server: PluginServerContext): ClientLink {
  // 同一个 helperId 可能同时有多个订阅：Paseo 每开一个窗口都会加载一次插件 client，这些窗口读同一份 ready.json，
  // 用同一个 helperId 作为 clientId 订阅。数组按订阅顺序排列，最后一个是当前订阅者：tunnel 请求交给它，状态列表里
  // 代表这个 client 的也是它；它断开后由还在线的窗口里最后订阅的那个接替，全部断开才把这个 client 删掉。
  const subscribers = new Map<string, Subscriber[]>();
  // 交互记录按 clientId 保留到订阅断开之后：helper 短暂重连不应该丢掉“最后交互”
  // 的先后关系；只保留最近若干个 helper，避免长期运行时无限增长。
  const lastInteractionByClient = new Map<string, number>();
  const LAST_INTERACTION_CLIENTS = 32;
  const pendingByTicket = new Map<string, PendingTunnel>();
  const pendingByRequest = new Map<string, PendingTunnel>();
  const handshakeSockets = new Set<Socket>();
  const recentTunnels: RecentTunnel[] = [];
  let nextSequence = 1;
  let tunnelServer: Server | null = null;
  let startingServer: Server | null = null;
  let rejectListenerStart: ((error: Error) => void) | null = null;
  let servicePath: string | null = null;
  let closed = false;

  function rememberInteraction(clientId: string, at: number): void {
    lastInteractionByClient.delete(clientId);
    lastInteractionByClient.set(clientId, at);
    if (lastInteractionByClient.size <= LAST_INTERACTION_CLIENTS) return;
    const oldest = lastInteractionByClient.keys().next().value;
    if (oldest !== undefined) lastInteractionByClient.delete(oldest);
  }

  /** 某个 clientId 的当前订阅者：最后一个订阅且还没断开的窗口。 */
  function currentSubscriber(clientId: string): Subscriber | null {
    const list = subscribers.get(clientId);
    return list && list.length > 0 ? list[list.length - 1] : null;
  }

  /** 所有 client 的当前订阅者；同一个 helperId 的多个窗口只算一个 client。 */
  function currentSubscribers(): Subscriber[] {
    const current: Subscriber[] = [];
    for (const list of subscribers.values()) {
      const latest = list[list.length - 1];
      if (latest) current.push(latest);
    }
    return current;
  }

  function activeSubscriber(): Subscriber | null {
    let active: Subscriber | null = null;
    for (const subscriber of currentSubscribers()) {
      if (!active) {
        active = subscriber;
        continue;
      }
      // 没有交互记录时都按 -1 比较，回退到订阅顺序。
      const candidate = subscriber.entry.lastInteractionAt ?? -1;
      const current = active.entry.lastInteractionAt ?? -1;
      if (
        candidate > current ||
        (candidate === current && subscriber.sequence > active.sequence)
      ) {
        active = subscriber;
      }
    }
    return active;
  }

  function statusEvent(): ClientLinkEvent {
    return {
      type: "status",
      activeClientId: activeSubscriber()?.entry.clientId ?? null,
      clients: currentSubscribers().map((subscriber) => subscriber.entry),
    };
  }

  function broadcastStatus(): void {
    const event = statusEvent();
    // 推送范围包括不是当前订阅者的窗口，它们接替之后面板状态直接是新的。
    for (const list of subscribers.values()) {
      for (const subscriber of list) {
        void subscriber.push(event).catch(() => {
          // 订阅刚断开时 push 会失败；断开回调会负责清理。
        });
      }
    }
  }

  function recordAudit(audit: RecentTunnel): void {
    recentTunnels.unshift(audit);
    if (recentTunnels.length > RECENT_TUNNEL_LIMIT) recentTunnels.length = RECENT_TUNNEL_LIMIT;
  }

  function settleResolve(pending: PendingTunnel, socket: Socket): void {
    if (pending.settled) {
      socket.destroy();
      return;
    }
    pending.settled = true;
    clearTimeout(pending.timer);
    pending.abortCleanup?.();
    pendingByTicket.delete(pending.ticketBytes.toString("hex"));
    pendingByRequest.delete(pending.requestId);
    handshakeSockets.delete(socket);
    pending.audit.outcome = "connected";
    pending.audit.error = null;
    // 交给调用方之前去掉握手阶段的空闲超时，长时间空闲的 ssh 连接不应该被断开。
    socket.setTimeout(0);
    pending.resolveRaw(socket);
  }

  function settleReject(pending: PendingTunnel, error: Error): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    pending.abortCleanup?.();
    pendingByTicket.delete(pending.ticketBytes.toString("hex"));
    pendingByRequest.delete(pending.requestId);
    pending.audit.outcome = "failed";
    pending.audit.error = error.message;
    pending.rejectRaw(error);
  }

  function rejectPendingsFor(clientId: string, error: Error): void {
    for (const pending of [...pendingByRequest.values()]) {
      if (pending.clientId === clientId) settleReject(pending, error);
    }
  }

  function acceptTunnelSocket(socket: Socket): void {
    handshakeSockets.add(socket);
    socket.on("close", () => handshakeSockets.delete(socket));
    socket.setNoDelay(true);
    socket.on("error", () => {
      // 配对前对端断开是正常失败，等超时清理 pending。
    });
    socket.setTimeout(TUNNEL_TIMEOUT_MS, () => socket.destroy());
    let buffered = Buffer.alloc(0);
    let pending: PendingTunnel | null = null;

    const onClose = (): void => {
      // helper 已经收到 ack 但在确认前断开时，连接实际上不可用；立即拒绝，
      // 不要等调用方把数据写进一个已经失效的通道。
      if (pending && !pending.settled) {
        settleReject(pending, new Error("helper 在确认握手前断开"));
      }
    };
    socket.once("close", onClose);
    const onEnd = (): void => {
      // allowHalfOpen 下对端只发 FIN 不会触发 close；确认前半关闭说明它不会再确认。
      if (pending && !pending.settled) {
        settleReject(pending, new Error("helper 在确认握手前断开"));
      }
    };
    socket.once("end", onEnd);

    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);

      if (!pending) {
        if (buffered.length < TICKET_BYTES) return;
        const received = buffered.subarray(0, TICKET_BYTES);
        const found = pendingByTicket.get(received.toString("hex"));
        if (!found || !timingSafeEqual(received, found.ticketBytes)) {
          socket.destroy();
          return;
        }
        pending = found;
        buffered = buffered.subarray(TICKET_BYTES);
        // helper 在收到 ack 后才开始转发字节；假 daemon 拿不到只经过可信通道的 ack。
        socket.write(pending.ackBytes);
      }

      if (buffered.length < HELPER_CONFIRM_BYTES) return;
      const confirm = buffered[0];
      buffered = buffered.subarray(HELPER_CONFIRM_BYTES);
      if (confirm !== HELPER_CONFIRM_BYTE) {
        socket.off("data", onData);
        socket.off("close", onClose);
        socket.off("end", onEnd);
        settleReject(pending, new Error("helper 未确认 daemon 握手"));
        socket.destroy();
        return;
      }

      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("end", onEnd);
      socket.pause();
      if (buffered.length > 0) socket.unshift(buffered);
      settleResolve(pending, socket);
    };
    socket.on("data", onData);
  }

  // listener 在插件加载时就常驻，避免第一次 tunnel 撞上 WSL NAT 的转发延迟；
  // 也避免懒启动时 close 与 listen 回调的竞态。
  const listenerReady = new Promise<number>((resolve, reject) => {
    rejectListenerStart = reject;
    const pendingServer = createServer({ allowHalfOpen: true }, acceptTunnelSocket);
    startingServer = pendingServer;
    const onError = (error: Error): void => {
      startingServer = null;
      rejectListenerStart = null;
      reject(error);
    };
    pendingServer.once("error", onError);
    pendingServer.listen(0, "127.0.0.1", () => {
      pendingServer.off("error", onError);
      startingServer = null;
      rejectListenerStart = null;
      if (closed) {
        pendingServer.close();
        reject(new Error("client-bridge 已停止"));
        return;
      }
      const address = pendingServer.address();
      if (!address || typeof address === "string") {
        pendingServer.close();
        reject(new Error("无法取得 tunnel listener 端口"));
        return;
      }
      tunnelServer = pendingServer;
      pendingServer.on("error", (error) => {
        console.error(`[client-bridge] tunnel listener 错误：${errorMessage(error)}`);
      });
      resolve(address.port);
    });
  });
  // 没有 connect 时 listener 启动失败不会被 await；提前消费，避免 unhandled rejection。
  void listenerReady.catch(() => {});

  async function connect(
    target: ClientTarget,
    options: ClientLinkConnectOptions = {},
  ): Promise<Socket> {
    if (closed) throw new Error("client-bridge 已停止");
    const subscriber = options.clientId ? currentSubscriber(options.clientId) : activeSubscriber();
    if (!subscriber) {
      throw new Error(
        options.clientId
          ? "目标 helper 的 Paseo 桌面客户端未连接"
          : "没有已连接的 Paseo 桌面客户端",
      );
    }
    let port: number;
    try {
      port = await listenerReady;
    } catch (error) {
      throw new Error(`tunnel listener 启动失败：${errorMessage(error)}`);
    }
    if (closed) throw new Error("client-bridge 已停止");
    // 订阅可能在等待 listener 的微任务里断开；此时 rejectPendingsFor 已经执行过。
    if (subscriber.signal.aborted) throw new Error("客户端已断开");

    const ticketBytes = randomBytes(TICKET_BYTES);
    const ticket = ticketBytes.toString("base64url");
    const ackBytes = randomBytes(ACK_BYTES);
    const ack = ackBytes.toString("base64url");
    const requestId = randomBytes(9).toString("base64url");
    const requestedBy = options.requestedBy ?? "unknown";
    const audit: RecentTunnel = {
      requestId,
      requestedBy,
      target,
      clientId: subscriber.entry.clientId,
      startedAt: new Date().toISOString(),
      outcome: "pending",
      error: null,
    };
    recordAudit(audit);

    let pending: PendingTunnel;
    const socketPromise = new Promise<Socket>((resolve, reject) => {
      pending = {
        requestId,
        ticket,
        ticketBytes,
        ackBytes,
        target,
        clientId: subscriber.entry.clientId,
        requestedBy,
        audit,
        settled: false,
        timer: setTimeout(() => {
          settleReject(pending, new Error("等待 helper 连接超时"));
        }, TUNNEL_TIMEOUT_MS),
        abortCleanup: null,
        resolveRaw: resolve,
        rejectRaw: reject,
      };
      pendingByTicket.set(ticketBytes.toString("hex"), pending);
      pendingByRequest.set(requestId, pending);

      const signal = options.signal;
      if (!signal) return;
      const onAbort = (): void => settleReject(pending, new Error("连接已取消"));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      pending.abortCleanup = () => signal.removeEventListener("abort", onAbort);
    });

    if (options.signal?.aborted) return socketPromise;
    // push 可能因为客户端链路拥塞而迟迟不 resolve；不能让它拖住已经创建的 socketPromise。
    void subscriber.push({
      type: "tunnel",
      requestId,
      target,
      requestedBy,
      port,
      ticket,
      ack,
    }).catch((error) => {
      settleReject(pending!, new Error(`向客户端发送 tunnel 请求失败：${errorMessage(error)}`));
    });
    return socketPromise;
  }

  server.handle(clientLinkSubscription, (input, context) => {
    if (closed) throw new Error("client-bridge 已停止");
    const list = subscribers.get(input.clientId) ?? [];
    // 新订阅成为当前订阅者；同一个 helper 重新订阅时保留最后交互时间，避免重连把活跃 client 切到别人。
    // 这个 helperId 的窗口全部断开后记录才会删，所以接替的窗口也沿用它。
    const previous = list[list.length - 1] ?? null;
    const lastInteractionAt =
      lastInteractionByClient.get(input.clientId) ?? previous?.entry.lastInteractionAt ?? null;
    const entry: ClientEntry = {
      ...input,
      connectedAt: new Date().toISOString(),
      lastInteractionAt,
    };
    const subscriber: Subscriber = {
      entry,
      sequence: nextSequence++,
      signal: context.signal,
      push: context.push,
    };
    subscribers.set(entry.clientId, [...list, subscriber]);
    if (previous) rejectPendingsFor(entry.clientId, new Error("客户端重新订阅，原连接已取消"));

    context.signal.addEventListener(
      "abort",
      () => {
        const current = subscribers.get(entry.clientId);
        const index = current ? current.indexOf(subscriber) : -1;
        if (!current || index < 0) return;
        const wasCurrent = index === current.length - 1;
        // 只移除断开的这个窗口；它排在最前时后面的窗口都还在线，最后一个接替成为当前订阅者。
        const remaining = current.filter((item) => item !== subscriber);
        if (remaining.length === 0) subscribers.delete(entry.clientId);
        else subscribers.set(entry.clientId, remaining);
        // 断开的是排在后面的窗口时，对外可见的 client 列表和 tunnel 归属都没变，不需要通知。
        if (!wasCurrent) return;
        rejectPendingsFor(entry.clientId, new Error("客户端已断开"));
        broadcastStatus();
      },
      { once: true },
    );
    broadcastStatus();
  });

  server.handle(clientLinkFail, ({ requestId, message }) => {
    const pending = pendingByRequest.get(requestId);
    if (pending) {
      settleReject(pending, new Error(message ?? "客户端未能建立 tunnel"));
      return { rejected: true };
    }
    // daemon 已经超时或调用方已经取消时 pending 会被清理，客户端随后才拿到的
    // helper 错误仍然有价值；补进审计并写日志，面板才能看到真实原因。
    const recent = recentTunnels.find((tunnel) => tunnel.requestId === requestId);
    if (!recent || recent.outcome !== "failed") return { rejected: false };
    const detail = message ?? "客户端未能建立 tunnel";
    if (recent.error !== detail && !recent.error?.includes(detail)) {
      recent.error = recent.error ? `${recent.error}；客户端随后上报：${detail}` : detail;
    }
    console.error(`[client-bridge] tunnel 失败上报迟到（${requestId}）：${detail}`);
    return { rejected: false };
  });

  server.handle(clientLinkTouch, ({ clientId }) => {
    const list = subscribers.get(clientId);
    if (!list || list.length === 0) return { accepted: false };
    const at = Date.now();
    // 交互记录属于这台机器，不属于某个窗口：同一个 helperId 的全部窗口一起更新，当前订阅的窗口断开后，
    // 接替的窗口带着最新的记录参与活跃 client 的比较。
    for (const subscriber of list) subscriber.entry.lastInteractionAt = at;
    rememberInteraction(clientId, at);
    broadcastStatus();
    return { accepted: true };
  });

  server.handle(clientLinkSnapshot, () => ({
    activeClientId: activeSubscriber()?.entry.clientId ?? null,
    clients: currentSubscribers().map((subscriber) => subscriber.entry),
    recentTunnels: recentTunnels.map((tunnel) => ({ ...tunnel })),
    servicePath,
  }));

  return {
    connect,
    activeClientId() {
      return activeSubscriber()?.entry.clientId ?? null;
    },
    setServicePath(path) {
      servicePath = path;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const pending of [...pendingByRequest.values()]) {
        settleReject(pending, new Error("client-bridge 已停止"));
      }
      subscribers.clear();
      if (startingServer) {
        startingServer.close();
        startingServer = null;
      }
      rejectListenerStart?.(new Error("client-bridge 已停止"));
      rejectListenerStart = null;
      tunnelServer?.close();
      tunnelServer = null;
      for (const socket of handshakeSockets) socket.destroy();
      handshakeSockets.clear();
    },
  };
}
