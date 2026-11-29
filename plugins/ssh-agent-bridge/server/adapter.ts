import { chmodSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { openLinkTunnel } from "./link-client";
import { prepareSocketDir } from "./local-socket";
import type { ActiveSshAgentTarget } from "./target";

// ssh-agent 协议里表示失败的完整消息：长度 1，类型 5。
const SSH_AGENT_FAILURE = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x05]);
const LOCAL_CONNECT_TIMEOUT_MS = 5_000;

export interface SshAgentBridgeOptions {
  socketPath: string;
  /** daemon 进程自己的 SSH_AUTH_SOCK；没有时传 null。 */
  fallbackSocketPath: string | null;
  /** client-bridge 插件在 daemon 本机提供的 link service socket。 */
  linkSocketPath: string;
  /** 查询 client-bridge 当前活跃 client，并取出该 client 的 ssh-agent 目标。 */
  resolveTarget(signal: AbortSignal): Promise<ActiveSshAgentTarget | null>;
}

export interface SshAgentBridge {
  ready: Promise<void>;
  /** 监听成功时返回 SSH_AUTH_SOCK 应该指向的路径。 */
  availablePath(): string | null;
  close(): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function pipeSockets(left: Socket, right: Socket): void {
  left.pipe(right);
  right.pipe(left);
  const destroyBoth = (): void => {
    left.destroy();
    right.destroy();
  };
  left.on("error", destroyBoth);
  right.on("error", destroyBoth);
  left.on("close", () => right.destroy());
  right.on("close", () => left.destroy());
}

function sendFailure(socket: Socket): void {
  if (socket.destroyed) return;
  socket.end(SSH_AGENT_FAILURE);
}

function waitForConnect(socket: Socket, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error("连接本地 SSH_AUTH_SOCK 超时"));
    }, timeoutMs);
    const onConnect = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

export function createSshAgentBridge(options: SshAgentBridgeOptions): SshAgentBridge {
  const socketPath = options.socketPath;
  const socketDir = process.platform === "win32" ? null : dirname(socketPath);
  const liveSockets = new Set<Socket>();
  let server: Server | null = null;
  let available = false;
  let failed = false;
  let closed = false;
  // 只有本进程成功 bind 过 socket 才能删除它；prepareSocketDir 失败时路径可能
  // 落在符号链接指向的目录里，close 不能按原路径 rmSync。
  let ownsSocket = false;

  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // 没有 agent 打开时 ready 的失败不会被 await；这里提前消费，避免 unhandled rejection。
  void ready.catch(() => {});

  function fail(error: unknown): void {
    available = false;
    failed = true;
    rejectReady(error instanceof Error ? error : new Error(String(error)));
  }

  function removeOwnedSocket(): void {
    if (process.platform === "win32" || !ownsSocket) return;
    try {
      rmSync(socketPath, { force: true });
    } catch (error) {
      console.error(`[ssh-agent-bridge] 删除 ssh-agent socket 失败：${errorMessage(error)}`);
    }
    ownsSocket = false;
  }

  function fallbackToLocal(local: Socket): void {
    const fallback = options.fallbackSocketPath;
    if (!fallback || samePath(fallback, socketPath)) {
      sendFailure(local);
      return;
    }
    const remote = connect({ path: fallback, allowHalfOpen: true });
    remote.on("error", () => {
      // waitForConnect 会在失败时清理；连接成功后的错误由 pipeSockets 处理。
    });
    void waitForConnect(remote, LOCAL_CONNECT_TIMEOUT_MS)
      .then(() => {
        if (local.destroyed) {
          remote.destroy();
          return;
        }
        pipeSockets(local, remote);
      })
      .catch((error) => {
        remote.destroy();
        console.error(`[ssh-agent-bridge] 回退本地 SSH_AUTH_SOCK 失败：${errorMessage(error)}`);
        sendFailure(local);
      });
  }

  function handleConnection(socket: Socket): void {
    liveSockets.add(socket);
    socket.on("close", () => liveSockets.delete(socket));
    socket.on("error", () => {
      // ssh 客户端提前断开是正常情况；后续逻辑自己检查 destroyed。
    });

    const abort = new AbortController();
    socket.on("close", () => abort.abort());

    void options
      .resolveTarget(abort.signal)
      .then((target) => {
        if (socket.destroyed) return;
        if (!target) {
          fallbackToLocal(socket);
          return;
        }
        return openLinkTunnel({
          socketPath: options.linkSocketPath,
          target: target.target,
          clientId: target.clientId,
          requestedBy: "ssh-agent",
          signal: abort.signal,
        })
          .then((remote) => {
            if (socket.destroyed) {
              remote.destroy();
              return;
            }
            // link service 在握手后立刻断开时，pipeSockets 会错过已经发生的 close。
            if (remote.destroyed) {
              fallbackToLocal(socket);
              return;
            }
            pipeSockets(socket, remote);
          })
          .catch((error) => {
            if (socket.destroyed) return;
            // 只在建立阶段回退；失败不会换到其他 client 重试。
            console.error(`[ssh-agent-bridge] 经 client-bridge 连接失败：${errorMessage(error)}`);
            fallbackToLocal(socket);
          });
      })
      .catch((error) => {
        if (socket.destroyed) return;
        console.error(`[ssh-agent-bridge] 查询活跃 client 失败：${errorMessage(error)}`);
        fallbackToLocal(socket);
      });
  }

  if (socketDir) {
    try {
      prepareSocketDir(socketDir);
      rmSync(socketPath, { force: true });
    } catch (error) {
      fail(error);
    }
  }

  if (!closed && !failed) {
    const listenServer = createServer({ allowHalfOpen: true }, handleConnection);
    server = listenServer;
    listenServer.once("error", fail);
    listenServer.listen(socketPath, () => {
      listenServer.off("error", fail);
      // listen 成功说明这个路径属于当前进程，之后 close 才能删除它。
      ownsSocket = true;
      if (closed) {
        listenServer.close();
        removeOwnedSocket();
        return;
      }
      try {
        if (process.platform !== "win32") chmodSync(socketPath, 0o600);
      } catch {
        // chmod 失败不影响监听；目录本身已经是 0700。
      }
      available = true;
      resolveReady();
      listenServer.on("error", (error) => {
        available = false;
        console.error(`[ssh-agent-bridge] ssh-agent listener 错误：${errorMessage(error)}`);
      });
      console.error(`[ssh-agent-bridge] ssh-agent 监听已启动：${socketPath}`);
    });
  }

  return {
    ready,
    availablePath() {
      return available && !closed ? socketPath : null;
    },
    close() {
      if (closed) return;
      closed = true;
      available = false;
      server?.close();
      server = null;
      for (const socket of liveSockets) socket.destroy();
      liveSockets.clear();
      removeOwnedSocket();
    },
  };
}
