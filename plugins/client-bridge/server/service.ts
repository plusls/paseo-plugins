import { chmodSync, rmSync } from "node:fs";
import { connect as createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { z } from "zod";
import { clientTargetSchema } from "../shared/link";
import type { ClientLink } from "./link";
import { prepareSocketDir, resolveLinkSocketPath } from "./socket";

const STATUS_OK = 1;
const STATUS_ERROR = 0;
const HEADER_BYTES = 4;
const MAX_REQUEST_BYTES = 4 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const ERROR_TEXT_LIMIT = 500;

const tunnelRequestSchema = z.object({
  target: clientTargetSchema,
  requestedBy: z.string().min(1).max(100),
  // 适配插件带上目标上报方的 helperId 时，只把请求交给那个 helper；
  // 不带时沿用“当前活跃 client”，供没有身份概念的通用调用方使用。
  clientId: z.string().min(1).max(100).optional(),
});

const activeClientRequestSchema = z.object({
  query: z.literal("active-client"),
});

const requestSchema = z.union([tunnelRequestSchema, activeClientRequestSchema]);

export interface LinkServiceOptions {
  home: string;
}

export interface LinkService {
  /** 适配插件按这个路径连接；路径在创建时就确定，不依赖监听是否成功。 */
  socketPath: string;
  ready: Promise<void>;
  close(): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function sendError(socket: Socket, message: string): void {
  if (socket.destroyed) return;
  const body = Buffer.from(message.slice(0, ERROR_TEXT_LIMIT), "utf8").subarray(0, 0xffff);
  const header = Buffer.alloc(3);
  header[0] = STATUS_ERROR;
  header.writeUInt16BE(body.length, 1);
  // 应答是这条连接上唯一的内容，写完就把连接彻底关掉；只 end() 的话写端关闭后连接还在，
  // 对端不关自己那一侧时会一直占着 listener 的连接。
  socket.end(Buffer.concat([header, body]), () => socket.destroy());
}

/** 查询响应和错误共用 3 字节头；成功时后面是 JSON `{ activeClientId }`。 */
function sendActiveClient(socket: Socket, activeClientId: string | null): void {
  if (socket.destroyed) return;
  const body = Buffer.from(JSON.stringify({ activeClientId }), "utf8");
  const header = Buffer.alloc(3);
  header[0] = STATUS_OK;
  header.writeUInt16BE(body.length, 1);
  // 同上，一次性应答写完就关闭连接。
  socket.end(Buffer.concat([header, body]), () => socket.destroy());
}

/**
 * 清掉同一路径上残留的 socket 文件；路径上已经有服务在监听时抛错，不抢占。
 * Paseo 允许用不同的 --id 把同一目录装两次（两个安装共用一份代码和 PASEO_HOME），后启动的实例直接
 * 删文件再监听的话，先启动实例的 listener 就再也连不上，而它退出时还会把这个路径删掉。
 * 同一 daemon 上用不同的 --id 把同一目录装两次时，两个实例的 link service 面对的是同一批订阅方，
 * 留先启动的那个就够用。
 */
function removeStaleSocket(socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = createConnection({ path: socketPath });
    probe.once("connect", () => {
      probe.destroy();
      reject(new Error(`${socketPath} 上已经有另一个 daemon 的 link service 在监听`));
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      probe.destroy();
      if (error.code === "ENOENT") {
        // 路径上什么都没有，不需要清理。
        resolve();
        return;
      }
      if (error.code !== "ECONNREFUSED") {
        reject(error);
        return;
      }
      // 上次异常退出留下的 socket 文件，没有进程在监听。
      try {
        rmSync(socketPath, { force: true });
        resolve();
      } catch (removeError) {
        reject(removeError instanceof Error ? removeError : new Error(String(removeError)));
      }
    });
  });
}

/** 读取长度前缀的 JSON 请求；成功后暂停 socket，把多余字节留给后续的双向转发。 */
function readRequest(socket: Socket): Promise<z.infer<typeof requestSchema>> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    let bodyLength: number | null = null;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("读取 link 请求超时"));
    }, REQUEST_TIMEOUT_MS);

    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (bodyLength === null) {
        if (buffered.length < HEADER_BYTES) return;
        bodyLength = buffered.readUInt32BE(0);
        buffered = buffered.subarray(HEADER_BYTES);
        if (bodyLength === 0 || bodyLength > MAX_REQUEST_BYTES) {
          cleanup();
          reject(new Error("link 请求大小无效"));
          return;
        }
      }
      if (buffered.length < bodyLength) return;
      const body = buffered.subarray(0, bodyLength);
      const extra = buffered.subarray(bodyLength);
      socket.pause();
      if (extra.length > 0) socket.unshift(extra);
      cleanup();
      try {
        const raw: unknown = JSON.parse(body.toString("utf8"));
        resolve(requestSchema.parse(raw));
      } catch (error) {
        reject(new Error(`link 请求无效：${errorMessage(error)}`));
      }
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("连接已关闭"));
    };
    const onEnd = (): void => {
      // allowHalfOpen 下对端半关闭不会触发 close；请求没发完就必须主动失败。
      cleanup();
      reject(new Error("请求未完整发送"));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onClose);
      socket.off("error", onError);
    };

    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onClose);
    socket.once("error", onError);
  });
}

async function handleConnection(link: ClientLink, socket: Socket): Promise<void> {
  socket.setNoDelay(true);
  socket.on("error", () => {
    // 适配插件提前断开是正常情况；失败路径会自行检查 destroyed。
  });
  const abort = new AbortController();
  let paired = false;
  socket.on("close", () => abort.abort());
  // 配对前收到 FIN 视为调用方放弃；配对后的 FIN 是合法半关闭，
  // 对端仍然要读回复，不能因此取消通道。
  socket.once("end", () => {
    if (!paired) abort.abort();
  });

  const request = await readRequest(socket);
  if ("query" in request) {
    sendActiveClient(socket, link.activeClientId());
    return;
  }
  const tunnel = await link.connect(request.target, {
    requestedBy: request.requestedBy,
    clientId: request.clientId,
    signal: abort.signal,
  });
  paired = true;
  // 目标或调用方在握手期间断开时，close 事件可能已经错过了；不检查的话另一端会一直挂着。
  if (socket.destroyed || tunnel.destroyed) {
    tunnel.destroy();
    socket.destroy();
    return;
  }
  socket.write(Buffer.from([STATUS_OK]));
  pipeSockets(socket, tunnel);
}

export function createLinkService(link: ClientLink, options: LinkServiceOptions): LinkService {
  const socketPath = resolveLinkSocketPath(options.home);
  const socketDir = process.platform === "win32" ? null : dirname(socketPath);
  const liveSockets = new Set<Socket>();
  let server: Server | null = null;
  let closed = false;
  let ownsSocket = false;
  let settled = false;

  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = () => {
      settled = true;
      resolve();
    };
    rejectReady = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
  });
  // 插件加载时不 await ready；提前消费，避免监听失败时出现 unhandled rejection。
  void ready.catch(() => {});

  const start = async (): Promise<void> => {
    if (socketDir) {
      prepareSocketDir(socketDir);
      // 同一路径属于先启动的实例：路径上已有服务在监听时 removeStaleSocket 抛错，残留的 socket 文件则清掉。
      await removeStaleSocket(socketPath);
    }
    if (closed) {
      rejectReady(new Error("client-bridge link service 已停止"));
      return;
    }
    const listenServer = createServer({ allowHalfOpen: true }, (socket) => {
      liveSockets.add(socket);
      socket.on("close", () => liveSockets.delete(socket));
      void handleConnection(link, socket).catch((error) => {
        sendError(socket, errorMessage(error));
      });
    });
    server = listenServer;
    const onListenError = (error: Error): void => {
      rejectReady(error);
    };
    listenServer.once("error", onListenError);
    listenServer.listen(socketPath, () => {
      listenServer.off("error", onListenError);
      if (closed) {
        listenServer.close();
        rejectReady(new Error("client-bridge link service 已停止"));
        return;
      }
      try {
        if (process.platform !== "win32") {
          // 先确认 chmod 成功再接管 socket，避免删除一个不属于本进程的路径。
          chmodSync(socketPath, 0o600);
        }
        ownsSocket = process.platform !== "win32";
      } catch (error) {
        listenServer.close();
        rejectReady(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      listenServer.on("error", (error) => {
        console.error(`[client-bridge] link service 错误：${errorMessage(error)}`);
      });
      resolveReady();
      console.error(`[client-bridge] link service 已启动：${socketPath}`);
    });
  };
  void start().catch((error) => {
    rejectReady(error instanceof Error ? error : new Error(String(error)));
  });

  return {
    socketPath,
    ready,
    close() {
      if (closed) return;
      closed = true;
      server?.close();
      server = null;
      for (const socket of liveSockets) socket.destroy();
      liveSockets.clear();
      if (ownsSocket) {
        try {
          rmSync(socketPath, { force: true });
        } catch (error) {
          console.error(`[client-bridge] 删除 link service socket 失败：${errorMessage(error)}`);
        }
        ownsSocket = false;
      }
      rejectReady(new Error("client-bridge link service 已停止"));
    },
  };
}
