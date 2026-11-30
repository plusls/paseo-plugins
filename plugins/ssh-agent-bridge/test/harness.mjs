import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createSshAgentBridge } from "./.build/server/adapter.js";
import { resolveSshAgentSocketPath } from "./.build/server/local-socket.js";

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** ms 毫秒后兑现为 false，用来断言“某件事没有发生”；定时器 unref，条件已经满足时不会拖住进程退出。 */
export function expiresIn(ms) {
  return new Promise((resolve) => {
    setTimeout(() => resolve(false), ms).unref();
  });
}

export async function waitFor(predicate, { timeout = 5000, interval = 50, message } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(interval);
  }
  throw new Error(message ?? `等待条件超时（${timeout}ms）`);
}

export async function makeHome(prefix = "cb-ssh-") {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeDir(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}

export async function readExact(socket, length) {
  let buffered = Buffer.alloc(0);
  while (buffered.length < length) {
    const [chunk] = await once(socket, "data");
    buffered = Buffer.concat([buffered, chunk]);
  }
  const value = buffered.subarray(0, length);
  const rest = buffered.subarray(length);
  if (rest.length > 0) socket.unshift(rest);
  return value;
}

export async function startUnixAgent(socketPath, prefix) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      socket.write(Buffer.concat([Buffer.from(prefix, "utf8"), chunk]));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    server,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function readFrame(socket) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    let bodyLength = null;
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (bodyLength === null) {
        if (buffered.length < 4) return;
        bodyLength = buffered.readUInt32BE(0);
        buffered = buffered.subarray(4);
      }
      if (buffered.length < bodyLength) return;
      socket.off("data", onData);
      socket.off("error", onError);
      try {
        resolve(JSON.parse(buffered.subarray(0, bodyLength).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    };
    const onError = (error) => {
      socket.off("data", onData);
      reject(error);
    };
    socket.on("data", onData);
    socket.once("error", onError);
  });
}

/**
 * 假的 client-bridge link service：读取请求帧，然后按 mode 返回成功或错误。
 * 成功模式下把调用方后续写入的数据加上 "link:" 前缀回显。
 */
export async function startFakeLinkService(home, options = {}) {
  const mode = options.mode ?? "ok";
  const message = options.message ?? "目标不可达";
  const hold = options.hold ?? false;
  const greeting = options.greeting ?? null;
  const sockets = new Set();
  const requests = [];
  const queries = [];
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\ssh-agent-bridge-test-${randomBytes(8).toString("hex")}`
      : path.join(home, `fake-link-${randomBytes(4).toString("hex")}.sock`);

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    void (async () => {
      const request = await readFrame(socket);
      if (request.query === "active-client") {
        queries.push(request);
        if (hold) return;
        if (mode === "error") {
          const body = Buffer.from(message, "utf8");
          const header = Buffer.alloc(3);
          header[0] = 0;
          header.writeUInt16BE(body.length, 1);
          socket.end(Buffer.concat([header, body]));
          return;
        }
        const body = Buffer.from(
          JSON.stringify({ activeClientId: options.activeClientId ?? null }),
        );
        const header = Buffer.alloc(3);
        header[0] = 1;
        header.writeUInt16BE(body.length, 1);
        socket.end(Buffer.concat([header, body]));
        return;
      }
      requests.push(request);
      if (hold) return;
      if (mode === "error") {
        const body = Buffer.from(message, "utf8");
        const header = Buffer.alloc(3);
        header[0] = 0;
        header.writeUInt16BE(body.length, 1);
        socket.end(Buffer.concat([header, body]));
        return;
      }
      socket.write(Buffer.from([1]));
      if (greeting) socket.write(Buffer.from(greeting, "utf8"));
      socket.on("data", (chunk) => {
        socket.write(Buffer.concat([Buffer.from("link:", "utf8"), chunk]));
      });
    })().catch(() => {});
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  return {
    socketPath,
    requests,
    queries,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      if (process.platform !== "win32") await fs.rm(socketPath, { force: true });
    },
  };
}

export function startBridge(t, home, options) {
  const socketPath = resolveSshAgentSocketPath(home);
  const bridge = createSshAgentBridge({ socketPath, ...options });
  t.after(() => bridge.close());
  return { bridge, socketPath };
}
