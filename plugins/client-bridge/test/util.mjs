import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const helperPath = path.join(pluginDir, "bin", "client-helper.cjs");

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

export async function makeTempHome(prefix = "paseo-client-bridge-test-") {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeDir(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}

export function helperEnv(home, extra = {}) {
  const env = { ...process.env, PASEO_HOME: home, ...extra };
  if (!Object.prototype.hasOwnProperty.call(extra, "SSH_AUTH_SOCK")) {
    delete env.SSH_AUTH_SOCK;
  }
  return env;
}

export function runHelper(home, action, extraEnv = {}) {
  return spawnSync(process.execPath, [helperPath, action], {
    env: helperEnv(home, extraEnv),
    encoding: "utf8",
    timeout: 15000,
  });
}

/** 异步版本：测试进程自己也要处理 HTTP 请求时不能阻塞事件循环。 */
export function runHelperAsync(home, action, extraEnv = {}) {
  const child = spawn(process.execPath, [helperPath, action], {
    env: helperEnv(home, extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  child.stderr.on("data", (chunk) => chunks.push(chunk));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status) => {
      resolve({ status, text: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

export function startHelperProcess(home, action = "start", extraEnv = {}) {
  const child = spawn(process.execPath, [helperPath, action], {
    env: helperEnv(home, extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  child.stderr.on("data", (chunk) => chunks.push(chunk));
  return {
    child,
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

export function readyPath(home) {
  return path.join(home, "client-helper", "ready", "ready.json");
}

export async function waitForReady(home, timeout = 5000) {
  return await waitFor(
    async () => {
      try {
        return JSON.parse(await fs.readFile(readyPath(home), "utf8"));
      } catch {
        return null;
      }
    },
    { timeout, message: "helper 没有写出 ready.json" },
  );
}

export function httpRequest({
  port,
  method = "GET",
  requestPath = "/",
  headers = {},
  body = null,
  timeout = 3000,
}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: "127.0.0.1", port, method, path: requestPath, headers, timeout },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("HTTP 请求超时")));
    request.on("error", reject);
    if (body !== null) request.write(body);
    request.end();
  });
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("无法取得空闲端口"));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}
