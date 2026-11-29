import { connect, type Socket } from "node:net";
import type { ClientTarget } from "../shared/target";

const LINK_TIMEOUT_MS = 5_000;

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
