import { connect, type Socket } from "node:net";
import type { ClientTarget } from "../shared/target";

// daemon 对一次 tunnel 最多等 10 秒（client-bridge/server/link.ts 的 TUNNEL_TIMEOUT_MS），等 helper
// 经客户端 host 代理回连；这里必须比它长，否则 daemon 还在等的正常慢路径会先被 ssh-agent 这边判成失败。
// 2 秒余量留给 daemon 把超时结果写回来。
const LINK_TIMEOUT_MS = 12_000;
const ACTIVE_CLIENT_TIMEOUT_MS = 2_000;
const QUERY_ERROR_LIMIT = 500;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface LinkTunnelOptions {
  socketPath: string;
  target: ClientTarget;
  /** 目标上报方的 helperId；client-bridge 据此只把请求交给对应的 helper。 */
  clientId?: string;
  requestedBy: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * 连接 client-bridge 的 link service，请求一条到 target 的通道。
 * 协议：4 字节大端长度 + JSON 请求；响应首字节 1 表示成功，0 表示后面跟着
 * 2 字节长度和错误文本。成功返回的 socket 已经处于暂停状态，多余字节已 unshift 回去。
 */
export function openLinkTunnel(options: LinkTunnelOptions): Promise<Socket> {
  const timeoutMs = options.timeoutMs ?? LINK_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    // 半关闭要一路保留，ssh 客户端关闭写端后仍然需要读 agent 的回复。
    const socket = connect({ path: options.socketPath, allowHalfOpen: true });
    let settled = false;
    let buffered = Buffer.alloc(0);
    let phase: "status" | "length" | "message" = "status";
    let errorLength = 0;
    let errorBody = Buffer.alloc(0);
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      socket.off("connect", onConnect);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const succeed = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.pause();
      if (buffered.length > 0) socket.unshift(buffered);
      buffered = Buffer.alloc(0);
      resolve(socket);
    };

    const onConnect = (): void => {
      const body = Buffer.from(
        JSON.stringify({
          target: options.target,
          requestedBy: options.requestedBy,
          clientId: options.clientId,
        }),
      );
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length, 0);
      socket.write(Buffer.concat([header, body]));
    };
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      while (!settled) {
        if (phase === "status") {
          if (buffered.length < 1) return;
          const status = buffered[0];
          buffered = buffered.subarray(1);
          if (status === 1) {
            succeed();
            return;
          }
          phase = "length";
          continue;
        }
        if (phase === "length") {
          if (buffered.length < 2) return;
          errorLength = buffered.readUInt16BE(0);
          buffered = buffered.subarray(2);
          errorBody = Buffer.alloc(0);
          phase = "message";
          if (errorLength === 0) {
            fail(new Error("client-bridge link service 拒绝了连接"));
            return;
          }
          continue;
        }
        const remaining = errorLength - errorBody.length;
        if (buffered.length < remaining) return;
        errorBody = Buffer.concat([errorBody, buffered.subarray(0, remaining)]);
        buffered = buffered.subarray(remaining);
        fail(
          new Error(
            errorBody.toString("utf8").slice(0, 500) || "client-bridge link service 拒绝了连接",
          ),
        );
        return;
      }
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => {
      if (!settled) fail(new Error("client-bridge link service 已关闭连接"));
    };
    const onAbort = (): void => fail(new Error("连接已取消"));

    timer = setTimeout(() => {
      fail(new Error("连接 client-bridge link service 超时"));
    }, timeoutMs);
    socket.once("connect", onConnect);
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export interface LinkActiveClientOptions {
  socketPath: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * 查询 client-bridge 当前按最后交互选出的活跃 client。
 * 协议：4 字节大端长度 + JSON `{ query: "active-client" }`；
 * 响应首字节 1 表示成功，后面是 2 字节长度和 JSON `{ activeClientId: string|null }`；
 * 首字节 0 表示错误，后面是 2 字节长度和错误文本。
 * link service 在 daemon 本机，正常是毫秒级，所以用比 tunnel 更短的超时。
 */
export function queryActiveClient(options: LinkActiveClientOptions): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? ACTIVE_CLIENT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const socket = connect({ path: options.socketPath, allowHalfOpen: true });
    let settled = false;
    let buffered = Buffer.alloc(0);
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      socket.off("connect", onConnect);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const succeed = (activeClientId: string | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      resolve(activeClientId);
    };

    const onConnect = (): void => {
      const body = Buffer.from(JSON.stringify({ query: "active-client" }));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length, 0);
      socket.write(Buffer.concat([header, body]));
    };
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 1) return;
      const status = buffered[0];
      if (status !== 0 && status !== 1) {
        fail(new Error(`client-bridge link service 返回了未知状态 ${status}`));
        return;
      }
      if (buffered.length < 3) return;
      const length = buffered.readUInt16BE(1);
      if (buffered.length < 3 + length) return;
      const body = buffered.subarray(3, 3 + length);
      if (status === 0) {
        const message =
          body.toString("utf8").slice(0, QUERY_ERROR_LIMIT) ||
          "client-bridge link service 拒绝了查询";
        fail(new Error(message));
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(body.toString("utf8"));
      } catch (error) {
        fail(new Error(`活跃 client 响应不是 JSON：${errorMessage(error)}`));
        return;
      }
      if (!value || typeof value !== "object" || !("activeClientId" in value)) {
        fail(new Error("活跃 client 响应缺少 activeClientId"));
        return;
      }
      const activeClientId = (value as { activeClientId: unknown }).activeClientId;
      if (
        activeClientId !== null &&
        (typeof activeClientId !== "string" || activeClientId.length === 0)
      ) {
        fail(new Error("活跃 client 响应的 activeClientId 无效"));
        return;
      }
      succeed(activeClientId);
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => {
      if (!settled) fail(new Error("client-bridge link service 已关闭连接"));
    };
    const onAbort = (): void => fail(new Error("连接已取消"));

    timer = setTimeout(() => {
      fail(new Error("查询 client-bridge 活跃 client 超时"));
    }, timeoutMs);
    socket.once("connect", onConnect);
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
