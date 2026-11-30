import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import {
  delay,
  freePort,
  helperEnv,
  helperPath,
  httpRequest,
  makeTempHome,
  readyPath,
  removeDir,
  runHelper,
  runHelperAsync,
  startHelperProcess,
  waitFor,
  waitForReady,
} from "./util.mjs";
import { HELPER_PROTOCOL_VERSION } from "./.build/shared/link.js";

const TOKEN = randomBytes(32).toString("base64url");
const HELPER_ID = randomBytes(16).toString("base64url");

function startServer(onConnection, options = {}) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(options, onConnection);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: address.port });
    });
  });
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // 已经退出但还没被父进程回收的进程也算不存活，不要让它拖住清理断言。
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closing = stat.lastIndexOf(")");
      if (closing !== -1 && stat[closing + 2] === "Z") return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 最小的 SOCKS5 CONNECT 代理，返回它收到的目标列表。测试里用它模拟 Paseo 桌面端
 * 为远程 host 起的本地代理；helper 应该通过它连到假 daemon 的 loopback。
 */
async function startSocks5Proxy(t) {
  const connections = [];
  const proxy = await startServer((socket) => {
    let buffer = Buffer.alloc(0);
    let stage = "greeting";
    const connectUpstream = (request) => {
      const host = `${request[4]}.${request[5]}.${request[6]}.${request[7]}`;
      const port = request.readUInt16BE(8);
      connections.push({ host, port });
      const upstream = net.createConnection({ host, port, allowHalfOpen: true });
      upstream.once("connect", () => {
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (buffer.length > 0) upstream.write(buffer);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.once("error", () => socket.destroy());
      upstream.once("close", () => socket.destroy());
      socket.once("close", () => upstream.destroy());
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting" && buffer.length >= 3) {
        const greeting = buffer.subarray(0, 3);
        buffer = buffer.subarray(3);
        assert.equal(greeting[0], 5, "SOCKS 版本不正确");
        assert.equal(greeting[2], 0, "helper 应该只提供无认证方式");
        socket.write(Buffer.from([5, 0]));
        stage = "request";
      }
      if (stage === "request" && buffer.length >= 10) {
        const request = buffer.subarray(0, 10);
        buffer = buffer.subarray(10);
        assert.equal(request[0], 5, "CONNECT 版本不正确");
        assert.equal(request[1], 1, "helper 应该发 CONNECT");
        assert.equal(request[3], 1, "helper 应该用 IPv4 地址");
        stage = "piping";
        connectUpstream(request);
      }
    });
    socket.on("error", () => {});
  });
  t.after(() => closeServer(proxy.server));
  return { ...proxy, connections };
}

test("start 写出 ready、目录权限、窄链接和 health 鉴权", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });

  const ready = await waitForReady(home);
  // helperEnv 会删掉 SSH_AUTH_SOCK；Windows 上 helper 这时会回退到默认的 OpenSSH 命名管道。
  const expectedTarget =
    process.platform === "win32"
      ? { kind: "pipe", path: "\\\\.\\pipe\\openssh-ssh-agent" }
      : null;
  assert.equal(ready.version, HELPER_PROTOCOL_VERSION);
  assert.equal(ready.pid, helper.child.pid);
  assert.equal(typeof ready.port, "number");
  assert.equal(Buffer.from(ready.token, "base64url").length, 32);
  assert.match(ready.helperId, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(ready.sshAgentTarget, expectedTarget);
  assert.ok(!Number.isNaN(Date.parse(ready.startedAt)));
  assert.ok(!helper.text().includes(ready.token), "启动日志不能包含 token");

  if (process.platform !== "win32") {
    assert.equal(statSync(path.join(home, "client-helper")).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(home, "client-helper", "ready")).mode & 0o777, 0o700);
    assert.equal(statSync(readyPath(home)).mode & 0o777, 0o600);
    assert.equal(statSync(path.join(home, "client-helper", "id")).mode & 0o777, 0o600);
  }
  assert.equal(
    readFileSync(path.join(home, "client-helper", "id"), "utf8"),
    ready.helperId,
    "helperId 必须持久化在 id 文件里",
  );

  const link = path.join(home, "desktop-attachments", "client-helper");
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(realpathSync(link), realpathSync(path.join(home, "client-helper", "ready")));

  const auth = { Authorization: `Bearer ${ready.token}` };
  const health = await httpRequest({ port: ready.port, requestPath: "/health", headers: auth });
  assert.equal(health.status, 200);
  const healthBody = JSON.parse(health.body.toString("utf8"));
  assert.deepEqual(healthBody, {
    ok: true,
    version: HELPER_PROTOCOL_VERSION,
    pid: helper.child.pid,
    helperId: ready.helperId,
    sshAgentTarget: expectedTarget,
  });

  // 命令行动作总会带上随机挑战；helper 要用 token 对它做 HMAC 回在 proof 里，证明自己持有 token。
  const challenge = randomBytes(16).toString("base64url");
  const challenged = await httpRequest({
    port: ready.port,
    requestPath: "/health",
    headers: { ...auth, "X-Paseo-Helper-Challenge": challenge },
  });
  assert.equal(challenged.status, 200);
  const challengedBody = JSON.parse(challenged.body.toString("utf8"));
  assert.equal(
    challengedBody.proof,
    createHmac("sha256", ready.token).update(challenge).digest("base64url"),
  );
  assert.equal(challengedBody.pid, helper.child.pid);

  const unauthorized = await httpRequest({ port: ready.port, requestPath: "/health" });
  assert.equal(unauthorized.status, 401);
  const wrongToken = await httpRequest({
    port: ready.port,
    requestPath: "/health",
    headers: { Authorization: `Bearer ${"A".repeat(43)}` },
  });
  assert.equal(wrongToken.status, 401);
  const wrongHost = await httpRequest({
    port: ready.port,
    requestPath: "/health",
    headers: { ...auth, Host: "evil.example" },
  });
  assert.equal(wrongHost.status, 403);

  const badOrigin = await httpRequest({
    port: ready.port,
    requestPath: "/health",
    headers: { ...auth, Origin: "https://evil.example" },
  });
  assert.equal(badOrigin.status, 403);
  const appOrigin = await httpRequest({
    port: ready.port,
    requestPath: "/health",
    headers: { ...auth, Origin: "paseo://app" },
  });
  assert.equal(appOrigin.status, 200);
  assert.equal(appOrigin.headers["access-control-allow-origin"], "paseo://app");
  const localOrigin = await httpRequest({
    port: ready.port,
    requestPath: "/health",
    headers: { ...auth, Origin: "http://localhost:12345" },
  });
  assert.equal(localOrigin.status, 200);

  const preflight = await httpRequest({
    port: ready.port,
    method: "OPTIONS",
    headers: {
      Origin: "paseo://app",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization, content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "paseo://app");
  assert.match(preflight.headers["access-control-allow-headers"], /authorization/);

  const shutdown = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/shutdown",
    headers: auth,
  });
  assert.equal(shutdown.status, 404);
  const malformed = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: { ...auth, "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.status, 400);
});

test("status、already running 和 stop", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  const status = runHelper(home, "status");
  assert.equal(status.status, 0);
  assert.match(status.stdout, /running/);
  assert.match(status.stdout, new RegExp(`pid：${ready.pid}`));
  assert.match(status.stdout, new RegExp(`端口：${ready.port}`));
  assert.ok(!status.stdout.includes(ready.token), "status 不能打印 token");

  const again = runHelper(home, "start");
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already running/);
  assert.equal(readJson(readyPath(home)).pid, ready.pid);

  const stopped = runHelper(home, "stop");
  assert.equal(stopped.status, 0);
  assert.match(stopped.stdout, /已停止/);
  assert.equal(existsSync(readyPath(home)), false);
  await waitFor(
    () => helper.child.exitCode !== null || helper.child.signalCode !== null,
    { message: "helper 进程没有退出" },
  );
  assert.equal(existsSync(path.join(home, "desktop-attachments", "client-helper")), true);

  const afterStop = runHelper(home, "status");
  assert.equal(afterStop.status, 0);
  assert.match(afterStop.stdout, /stopped/);
});

test("background 启动脱离控制台的 helper，日志可查且发起进程退出后仍存活", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helperDir = path.join(home, "client-helper");
  let helperPid = null;
  let launcher = null;
  // 无论断言在哪一步失败，都要先停掉 detached helper，再删除临时目录。
  t.after(async () => {
    // background 最多 10 秒返回；等它退出后再清理，避免漏掉仍在启动的 helper。
    if (launcher && launcher.child.exitCode === null && launcher.child.signalCode === null) {
      try {
        await waitFor(
          () => launcher.child.exitCode !== null || launcher.child.signalCode !== null,
          { timeout: 12000 },
        );
      } catch {
        launcher.child.kill("SIGKILL");
      }
    }
    if (helperPid === null) {
      try {
        helperPid = readJson(readyPath(home)).pid;
      } catch {
        // 没有 ready.json 说明还没有 helper 被拉起
      }
    }
    runHelper(home, "stop");
    if (helperPid !== null && isProcessAlive(helperPid)) {
      try {
        process.kill(helperPid, "SIGKILL");
      } catch {
        // 进程在检查和发信号之间退出了
      }
    }
    await removeDir(home);
  });

  launcher = startHelperProcess(home, "background");
  const exitCode = await new Promise((resolve) => {
    launcher.child.once("close", (code) => resolve(code));
  });
  assert.equal(exitCode, 0, launcher.text());
  assert.match(launcher.text(), /已在后台启动：pid \d+，端口 \d+/);
  assert.match(launcher.text(), /stdout：/);
  assert.match(launcher.text(), /stderr：/);

  const ready = await waitForReady(home);
  helperPid = ready.pid;
  assert.notEqual(ready.pid, launcher.child.pid, "helper 不能是发起 background 的父进程");
  assert.equal(isProcessAlive(ready.pid), true, "发起进程退出后 helper 仍应存活");

  const logNames = readdirSync(helperDir);
  const outLogName = logNames.find((name) => /^helper-.+\.out\.log$/.test(name));
  const errLogName = logNames.find((name) => /^helper-.+\.err\.log$/.test(name));
  assert.ok(outLogName, `缺少 out.log：${logNames.join(", ")}`);
  assert.ok(errLogName, `缺少 err.log：${logNames.join(", ")}`);
  const outLog = readFileSync(path.join(helperDir, outLogName), "utf8");
  assert.match(outLog, /已就绪/);
  assert.match(outLog, /启动脚本的 stop/);
  assert.ok(!outLog.includes(ready.token), "后台日志不能包含 token");

  // 已有健康 helper 时 background 直接返回，不再创建新的日志和进程。
  const again = runHelper(home, "background");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already running/);
  assert.equal(readJson(readyPath(home)).pid, ready.pid);
  assert.equal(
    readdirSync(helperDir).filter((name) => /\.(out|err)\.log$/.test(name)).length,
    2,
    "already running 时不能新建日志文件",
  );

  const stopped = runHelper(home, "stop");
  assert.equal(stopped.status, 0);
  assert.match(stopped.stdout, /已停止/);
  await waitFor(() => !isProcessAlive(ready.pid), { message: "stop 后 helper 没有退出" });
  assert.equal(existsSync(readyPath(home)), false);
});

test("background 把相对的 PASEO_HOME 解析成绝对路径后再交给子进程", { timeout: 30000 }, async (t) => {
  const root = await makeTempHome();
  const cwd = path.join(root, "cwd");
  mkdirSync(cwd, { recursive: true });
  // shell 里 PASEO_HOME 可以写成相对当前目录的路径；background 拉起的子进程 cwd 换成了 helper 目录。
  const home = path.join(cwd, "relhome");
  let helperPid = null;
  t.after(async () => {
    if (helperPid === null) {
      try {
        helperPid = readJson(readyPath(home)).pid;
      } catch {
        // 没有 ready.json 说明还没有 helper 被拉起
      }
    }
    runHelper(home, "stop");
    if (helperPid !== null && isProcessAlive(helperPid)) {
      try {
        process.kill(helperPid, "SIGKILL");
      } catch {
        // 进程在检查和发信号之间退出了
      }
    }
    await removeDir(root);
  });

  const launcher = spawn(process.execPath, [helperPath, "background"], {
    cwd,
    env: helperEnv("relhome"),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks = [];
  launcher.stdout.on("data", (chunk) => chunks.push(chunk));
  launcher.stderr.on("data", (chunk) => chunks.push(chunk));
  const exitCode = await new Promise((resolve) => launcher.once("close", resolve));
  const text = Buffer.concat(chunks).toString("utf8");
  assert.equal(exitCode, 0, text);
  assert.match(text, /已在后台启动/, text);

  const ready = await waitForReady(home);
  helperPid = ready.pid;
  assert.equal(
    existsSync(path.join(home, "client-helper", "relhome")),
    false,
    "子进程不能把自己的 cwd 当成 PASEO_HOME 的基准，在 helper 目录下再建一层 home",
  );
});

test("background 在子进程提前退出时报告退出码和 stderr 日志", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helperDir = path.join(home, "client-helper");
  mkdirSync(helperDir, { recursive: true });
  // ready 是普通文件而不是目录：子进程创建 ready 目录时会立即失败并退出。
  writeFileSync(path.join(helperDir, "ready"), "");
  t.after(() => removeDir(home));

  const result = runHelper(home, "background");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /提前退出：退出码 1/);
  assert.match(result.stderr, /stderr：/);

  const errLogName = readdirSync(helperDir).find((name) => /^helper-.+\.err\.log$/.test(name));
  assert.ok(errLogName, "缺少 err.log");
  assert.match(readFileSync(path.join(helperDir, errLogName), "utf8"), /执行失败/);
});

test("restart 用新进程替换旧 helper", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const first = startHelperProcess(home);
  t.after(async () => {
    first.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const oldReady = await waitForReady(home);

  const restarted = startHelperProcess(home, "restart");
  t.after(() => restarted.child.kill("SIGKILL"));
  const newReady = await waitFor(
    async () => {
      try {
        const current = readJson(readyPath(home));
        return current.pid !== oldReady.pid ? current : null;
      } catch {
        return null;
      }
    },
    { message: "restart 没有写出新的 ready.json" },
  );
  assert.equal(newReady.pid, restarted.child.pid);
  assert.equal(newReady.helperId, oldReady.helperId, "restart 必须复用同一个 helperId");
  await waitFor(
    () => first.child.exitCode !== null || first.child.signalCode !== null,
    { message: "旧 helper 没有退出" },
  );

  const stopped = runHelper(home, "stop");
  assert.equal(stopped.status, 0);
  assert.equal(existsSync(readyPath(home)), false);
  await waitFor(
    () => restarted.child.exitCode !== null || restarted.child.signalCode !== null,
    { message: "restart 进程没有退出" },
  );
});

test("start 清理 pid 已经退出的 stale ready", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const port = await freePort();
  // 取一个不可能存在的 PID：Linux 的 pid_max 由内核限制，Windows 的 PID 是 4 的倍数。
  const stalePid = 2147483647;
  mkdirSync(path.join(home, "client-helper", "ready"), { recursive: true });
  writeFileSync(
    readyPath(home),
    JSON.stringify({
      version: 1,
      port,
      pid: stalePid,
      token: TOKEN,
      helperId: HELPER_ID,
      sshAgentTarget: null,
      startedAt: new Date(0).toISOString(),
    }),
  );

  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });

  const ready = await waitFor(
    async () => {
      try {
        const current = readJson(readyPath(home));
        return current.pid !== stalePid ? current : null;
      } catch {
        return null;
      }
    },
    { message: "start 没有替换 stale ready" },
  );
  assert.notEqual(ready.pid, stalePid);
  assert.match(helper.text(), new RegExp(`清理 pid ${stalePid} 残留的 ready\\.json`));

  const stopped = runHelper(home, "stop");
  assert.equal(stopped.status, 0);
});

test("start 遇到另一个存活进程的启动锁时拒绝启动", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome();
  t.after(() => removeDir(home));
  const lockFile = path.join(home, "client-helper", "ready", "start.lock");
  mkdirSync(path.dirname(lockFile), { recursive: true });
  writeFileSync(lockFile, String(process.pid));

  const result = runHelper(home, "start");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /正在启动/);
  assert.equal(readFileSync(lockFile, "utf8"), String(process.pid), "不能删除活进程的锁");
});

test("start 清理已经退出的启动锁并写出 ready", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const lockFile = path.join(home, "client-helper", "ready", "start.lock");
  mkdirSync(path.dirname(lockFile), { recursive: true });
  // 一个不可能存在的 PID；helper 应把这份锁当成上次异常退出的残留。
  writeFileSync(lockFile, "2147483647");

  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });

  const ready = await waitForReady(home);
  assert.match(ready.helperId, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(existsSync(lockFile), false, "写出 ready 后必须释放启动锁");
});

test("start 遇到还没写入 pid 的启动锁时拒绝启动", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome();
  t.after(() => removeDir(home));
  const lockFile = path.join(home, "client-helper", "ready", "start.lock");
  mkdirSync(path.dirname(lockFile), { recursive: true });
  // 启动锁先建空文件再写 pid；另一个正在启动的进程恰好停在这两步之间，它的锁刚建好。
  writeFileSync(lockFile, "");

  const result = runHelper(home, "start");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /正在启动/);
  assert.equal(existsSync(lockFile), true, "不能删除另一个进程正在创建的锁");
});

test("start 清理超过等待时间仍没有 pid 的启动锁并写出 ready", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const lockFile = path.join(home, "client-helper", "ready", "start.lock");
  mkdirSync(path.dirname(lockFile), { recursive: true });
  writeFileSync(lockFile, "");
  // 写 pid 之前就崩溃的进程留下的锁：文件已经存在很久了。
  const longAgo = new Date(Date.now() - 60_000);
  utimesSync(lockFile, longAgo, longAgo);

  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });

  await waitForReady(home);
  assert.equal(existsSync(lockFile), false, "写出 ready 后必须释放启动锁");
});

test("health 失败时 stop 只清理 ready.json，不给记录的 PID 发信号", { timeout: 30000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("需要 POSIX 的 sleep 命令");
    return;
  }
  const home = await makeTempHome();
  const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(async () => {
    sleeper.kill("SIGKILL");
    await removeDir(home);
  });

  const port = await freePort();
  mkdirSync(path.join(home, "client-helper", "ready"), { recursive: true });
  writeFileSync(
    readyPath(home),
    JSON.stringify({
      version: 1,
      port,
      pid: sleeper.pid,
      token: TOKEN,
      helperId: HELPER_ID,
      sshAgentTarget: null,
      startedAt: new Date().toISOString(),
    }),
  );

  const stopped = runHelper(home, "stop");
  assert.equal(stopped.status, 0);
  assert.match(stopped.stdout, /不结束进程/);
  assert.equal(existsSync(readyPath(home)), false);
  // 给 SIGTERM 留出送达和生效的时间，再确认无关进程没有被结束。
  await delay(300);
  assert.equal(sleeper.exitCode, null);
  assert.equal(sleeper.signalCode, null);
});

test("stop 能处理没有 helperId 的旧版 ready", { timeout: 30000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("需要 POSIX 的 sleep 命令");
    return;
  }
  const home = await makeTempHome();
  const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
  const health = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: 2, pid: sleeper.pid }));
  });
  await new Promise((resolve, reject) => {
    health.once("error", reject);
    health.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => health.close(resolve));
    await removeDir(home);
  });

  mkdirSync(path.join(home, "client-helper", "ready"), { recursive: true });
  writeFileSync(
    readyPath(home),
    JSON.stringify({
      version: 2,
      port: health.address().port,
      pid: sleeper.pid,
      token: TOKEN,
      sshAgentTarget: null,
      startedAt: new Date().toISOString(),
    }),
  );

  const stopped = await runHelperAsync(home, "stop");
  assert.equal(stopped.status, 0);
  assert.match(stopped.text, /已停止/);
  assert.equal(existsSync(readyPath(home)), false);
  await waitFor(() => sleeper.exitCode !== null || sleeper.signalCode !== null, {
    message: "旧版 ready 记录的进程没有被停止",
  });
});

test("stop 不给无法证明持有 token 的 /health 应答方记录的 PID 发信号", { timeout: 30000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("需要 POSIX 的 sleep 命令");
    return;
  }
  const home = await makeTempHome();
  const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
  // helper 退出后它的端口被别的服务占用：这个 stub 不看 Authorization、也回不出 proof，却报出无关进程的 pid。
  const squatter = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: 4, pid: sleeper.pid }));
  });
  await new Promise((resolve, reject) => {
    squatter.once("error", reject);
    squatter.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => squatter.close(resolve));
    await removeDir(home);
  });

  mkdirSync(path.join(home, "client-helper", "ready"), { recursive: true });
  writeFileSync(
    readyPath(home),
    JSON.stringify({
      version: HELPER_PROTOCOL_VERSION,
      port: squatter.address().port,
      pid: sleeper.pid,
      token: TOKEN,
      helperId: HELPER_ID,
      sshAgentTarget: null,
      startedAt: new Date().toISOString(),
    }),
  );

  const stopped = await runHelperAsync(home, "stop");
  assert.equal(stopped.status, 0);
  assert.match(stopped.text, /不结束进程/);
  assert.equal(existsSync(readyPath(home)), false);
  // 给 SIGTERM 留出送达和生效的时间，再确认无关进程没有被结束。
  await delay(300);
  assert.equal(sleeper.exitCode, null);
  assert.equal(sleeper.signalCode, null);
});

test("start 清理 health 失败的残留记录后继续启动", { timeout: 30000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("需要 POSIX 的 sleep 命令");
    return;
  }
  const home = await makeTempHome();
  const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(async () => {
    sleeper.kill("SIGKILL");
    await removeDir(home);
  });

  const port = await freePort();
  mkdirSync(path.join(home, "client-helper", "ready"), { recursive: true });
  writeFileSync(
    readyPath(home),
    JSON.stringify({
      version: 1,
      port,
      pid: sleeper.pid,
      token: TOKEN,
      helperId: HELPER_ID,
      sshAgentTarget: null,
      startedAt: new Date().toISOString(),
    }),
  );

  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
  });

  const ready = await waitFor(
    async () => {
      try {
        const current = readJson(readyPath(home));
        return current.pid !== sleeper.pid ? current : null;
      } catch {
        return null;
      }
    },
    { message: "start 没有清理 health 失败的残留记录" },
  );
  assert.notEqual(ready.pid, sleeper.pid);
  assert.match(helper.text(), new RegExp(`清理 pid ${sleeper.pid} 残留的 ready\\.json`));
  assert.equal(sleeper.exitCode, null, "start 不能结束残留记录里的进程");
  assert.equal(sleeper.signalCode, null);

  const stopped = runHelper(home, "stop");
  assert.equal(stopped.status, 0);
});

test("SIGHUP 退出时清理 ready.json", { timeout: 30000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows 不支持 SIGHUP");
    return;
  }
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    await removeDir(home);
  });
  await waitForReady(home);

  helper.child.kill("SIGHUP");
  await waitFor(
    () => helper.child.exitCode !== null || helper.child.signalCode !== null,
    { message: "SIGHUP 后 helper 没有退出" },
  );
  assert.equal(existsSync(readyPath(home)), false);
});

test("已有链接指向别处时拒绝启动并且不删除链接", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  t.after(() => removeDir(home));
  const attachments = path.join(home, "desktop-attachments");
  const wrongTarget = path.join(home, "wrong-target");
  mkdirSync(attachments, { recursive: true });
  mkdirSync(wrongTarget);
  const link = path.join(attachments, "client-helper");
  symlinkSync(wrongTarget, link, process.platform === "win32" ? "junction" : "dir");

  const result = runHelper(home, "start");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /不会自动/);
  assert.equal(realpathSync(link), realpathSync(wrongTarget));
});

test("未知动作返回非零", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome();
  t.after(() => removeDir(home));
  const result = runHelper(home, "bogus");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /未知动作/);
});

test("POST /tunnel 把 TCP 目标接到假 daemon，校验 ack 后转发", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  const received = [];
  const target = await startServer((socket) => {
    socket.on("data", (chunk) => {
      received.push(chunk.toString("utf8"));
      socket.write(`echo:${chunk.toString("utf8")}`);
    });
  });
  t.after(() => closeServer(target.server));

  const ack = randomBytes(32).toString("base64url");
  let daemonSocket = null;
  let ticketBytes = null;
  let buffered = Buffer.alloc(0);
  const daemon = await startServer((socket) => {
    daemonSocket = socket;
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!ticketBytes && buffered.length >= 32) {
        ticketBytes = buffered.subarray(0, 32);
        buffered = buffered.subarray(32);
        // ack 和业务数据一次写入，覆盖 readExact 把多余字节留给转发的路径。
        socket.write(
          Buffer.concat([Buffer.from(ack, "base64url"), Buffer.from("from-daemon")]),
        );
      }
    });
  });
  t.after(async () => {
    daemonSocket?.destroy();
    await closeServer(daemon.server);
  });

  const ticket = randomBytes(32).toString("base64url");
  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "tcp", host: "127.0.0.1", port: target.port },
      requestedBy: "test",
      port: daemon.port,
      requestId: randomBytes(9).toString("base64url"),
      ticket,
      ack,
    }),
    timeout: 5000,
  });
  assert.equal(response.status, 200, response.body.toString("utf8"));

  await waitFor(() => daemonSocket, { message: "helper 没有连接假 daemon" });
  await waitFor(() => ticketBytes !== null, { message: "假 daemon 没有收到 ticket" });
  assert.deepEqual(ticketBytes, Buffer.from(ticket, "base64url"));
  await waitFor(() => received.length > 0, { message: "目标没有收到 daemon 数据" });
  assert.equal(received[0], "from-daemon");
  // helper 校验 ack 并确认目标存活后，先写 1 字节确认；假 daemon 收到的是确认而不是业务数据。
  await waitFor(() => buffered.length > 0, { message: "helper 没有确认握手" });
  assert.equal(buffered[0], 0x01, "helper 握手确认字节不正确");

  daemonSocket.write("to-agent");
  await waitFor(() => buffered.toString("utf8").includes("echo:to-agent"), {
    message: "daemon 没有收到目标的回声",
  });
  assert.ok(!helper.text().includes(ready.token), "tunnel 日志不能包含 token");
});

test("POST /tunnel 经客户端 SOCKS5 连接 daemon", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  const received = [];
  const target = await startServer((socket) => {
    socket.on("data", (chunk) => {
      received.push(chunk.toString("utf8"));
      socket.write(`echo:${chunk.toString("utf8")}`);
    });
  });
  t.after(() => closeServer(target.server));

  const ack = randomBytes(32).toString("base64url");
  let daemonSocket = null;
  let ticketBytes = null;
  let buffered = Buffer.alloc(0);
  const daemon = await startServer((socket) => {
    daemonSocket = socket;
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!ticketBytes && buffered.length >= 32) {
        ticketBytes = buffered.subarray(0, 32);
        buffered = buffered.subarray(32);
        socket.write(Buffer.from(ack, "base64url"));
      }
    });
  });
  t.after(async () => {
    daemonSocket?.destroy();
    await closeServer(daemon.server);
  });

  const proxy = await startSocks5Proxy(t);
  const ticket = randomBytes(32).toString("base64url");
  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "tcp", host: "127.0.0.1", port: target.port },
      requestedBy: "test",
      port: daemon.port,
      socksPort: proxy.port,
      requestId: randomBytes(9).toString("base64url"),
      ticket,
      ack,
    }),
    timeout: 5000,
  });
  assert.equal(response.status, 200, response.body.toString("utf8"));

  await waitFor(() => daemonSocket, { message: "helper 没有经代理连接假 daemon" });
  assert.deepEqual(proxy.connections, [{ host: "127.0.0.1", port: daemon.port }]);
  await waitFor(() => ticketBytes !== null, { message: "假 daemon 没有收到 ticket" });
  assert.deepEqual(ticketBytes, Buffer.from(ticket, "base64url"));

  daemonSocket.write("to-agent");
  await waitFor(() => received.length > 0, { message: "目标没有收到 daemon 数据" });
  await waitFor(() => buffered.toString("utf8").includes("echo:to-agent"), {
    message: "daemon 没有收到目标的回声",
  });
});

test("POST /tunnel host 代理连不上时返回明确的 502", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  const target = await startServer(() => {});
  t.after(() => closeServer(target.server));

  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "tcp", host: "127.0.0.1", port: target.port },
      requestedBy: "test",
      port: await freePort(),
      socksPort: await freePort(),
      requestId: randomBytes(9).toString("base64url"),
      ticket: randomBytes(32).toString("base64url"),
      ack: randomBytes(32).toString("base64url"),
    }),
    timeout: 5000,
  });
  assert.equal(response.status, 502);
  const body = JSON.parse(response.body.toString("utf8"));
  assert.match(body.error, /host 代理/);
  assert.match(body.error, /ECONNREFUSED|连接超时/);
});

test("POST /tunnel daemon 半关闭写端后仍能转发目标的回复", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  const targetReceived = [];
  const target = await startServer(
    (socket) => {
      socket.on("data", (chunk) => targetReceived.push(chunk));
      socket.on("end", () => {
        // 收到 FIN 后目标还能写回复；如果 helper 没有保留半关闭，这里的数据会被截断。
        socket.end("after-fin");
      });
    },
    { allowHalfOpen: true },
  );
  t.after(() => closeServer(target.server));

  const ack = randomBytes(32).toString("base64url");
  let daemonSocket = null;
  let buffered = Buffer.alloc(0);
  let ackSent = false;
  const daemon = await startServer(
    (socket) => {
      daemonSocket = socket;
      socket.on("data", (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        if (!ackSent && buffered.length >= 32) {
          ackSent = true;
          buffered = buffered.subarray(32);
          socket.write(Buffer.from(ack, "base64url"));
        }
      });
    },
    { allowHalfOpen: true },
  );
  t.after(async () => {
    daemonSocket?.destroy();
    await closeServer(daemon.server);
  });

  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "tcp", host: "127.0.0.1", port: target.port },
      requestedBy: "test",
      port: daemon.port,
      requestId: randomBytes(9).toString("base64url"),
      ticket: randomBytes(32).toString("base64url"),
      ack,
    }),
    timeout: 5000,
  });
  assert.equal(response.status, 200, response.body.toString("utf8"));
  await waitFor(() => daemonSocket, { message: "helper 没有连接假 daemon" });

  daemonSocket.end("to-target");
  await waitFor(() => targetReceived.length > 0, { message: "目标没有收到 daemon 数据" });
  assert.equal(Buffer.concat(targetReceived).toString("utf8"), "to-target");
  await waitFor(() => buffered.toString("utf8").includes("after-fin"), {
    message: "daemon 半关闭后没有收到目标的回复",
  });
});

test("POST /tunnel daemon 的 ack 不匹配时返回 502 并断开两端", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  let targetClosed = false;
  const targetReceived = [];
  const target = await startServer((socket) => {
    socket.on("data", (chunk) => {
      targetReceived.push(chunk);
    });
    socket.on("close", () => {
      targetClosed = true;
    });
    socket.on("error", () => {});
  });
  t.after(() => closeServer(target.server));

  let daemonSocket = null;
  let daemonClosed = false;
  let buffered = Buffer.alloc(0);
  const daemon = await startServer((socket) => {
    daemonSocket = socket;
    socket.on("close", () => {
      daemonClosed = true;
    });
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length >= 32) {
        buffered = buffered.subarray(32);
        socket.write(randomBytes(32));
      }
    });
  });
  t.after(async () => {
    daemonSocket?.destroy();
    await closeServer(daemon.server);
  });

  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "tcp", host: "127.0.0.1", port: target.port },
      requestedBy: "test",
      port: daemon.port,
      requestId: randomBytes(9).toString("base64url"),
      ticket: randomBytes(32).toString("base64url"),
      ack: randomBytes(32).toString("base64url"),
    }),
    timeout: 5000,
  });
  assert.equal(response.status, 502);
  assert.match(response.body.toString("utf8"), /无法确认 daemon/);
  await waitFor(() => targetClosed, { message: "ack 不匹配时目标 socket 没有断开" });
  await waitFor(() => daemonClosed, { message: "ack 不匹配时 daemon socket 没有断开" });
  assert.equal(targetReceived.length, 0, "ack 不匹配时不能把 daemon 的数据转给目标");
});

test("POST /tunnel daemon 不回 ack 时超时返回 502 并断开两端", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  let targetClosed = false;
  const targetReceived = [];
  const target = await startServer((socket) => {
    socket.on("data", (chunk) => {
      targetReceived.push(chunk);
    });
    socket.on("close", () => {
      targetClosed = true;
    });
    socket.on("error", () => {});
  });
  t.after(() => closeServer(target.server));

  let daemonSocket = null;
  let daemonClosed = false;
  const daemon = await startServer((socket) => {
    daemonSocket = socket;
    socket.on("close", () => {
      daemonClosed = true;
    });
    // 只读 ticket，不写 ack。
    socket.on("data", () => {});
  });
  t.after(async () => {
    daemonSocket?.destroy();
    await closeServer(daemon.server);
  });

  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "tcp", host: "127.0.0.1", port: target.port },
      requestedBy: "test",
      port: daemon.port,
      requestId: randomBytes(9).toString("base64url"),
      ticket: randomBytes(32).toString("base64url"),
      ack: randomBytes(32).toString("base64url"),
    }),
    timeout: 8000,
  });
  assert.equal(response.status, 502);
  assert.match(response.body.toString("utf8"), /无法确认 daemon/);
  await waitFor(() => targetClosed, { message: "等 ack 超时后目标 socket 没有断开" });
  await waitFor(() => daemonClosed, { message: "等 ack 超时后 daemon socket 没有断开" });
  assert.equal(targetReceived.length, 0, "没有收到 ack 时不能把 daemon 的数据转给目标");
});

test("POST /tunnel 目标在等 ack 期间断开时返回 502 并断开 daemon", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  // 目标先连上，然后在 helper 等 ack 的窗口里复位。close 事件发生在 pipeTunnel
  // 挂监听之前，如果不单独检查 destroyed，daemon 一端就不会被关闭。
  const target = await startServer((socket) => {
    socket.on("error", () => {});
    setTimeout(() => socket.resetAndDestroy(), 50);
  });
  t.after(() => closeServer(target.server));

  const ack = randomBytes(32).toString("base64url");
  let daemonSocket = null;
  let daemonClosed = false;
  let buffered = Buffer.alloc(0);
  let replied = false;
  const daemon = await startServer((socket) => {
    daemonSocket = socket;
    socket.on("close", () => {
      daemonClosed = true;
    });
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!replied && buffered.length >= 32) {
        replied = true;
        buffered = buffered.subarray(32);
        // 等到目标已经复位之后再回正确的 ack。
        setTimeout(() => {
          if (!socket.destroyed) socket.write(Buffer.from(ack, "base64url"));
        }, 300);
      }
    });
  });
  t.after(async () => {
    daemonSocket?.destroy();
    await closeServer(daemon.server);
  });

  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "tcp", host: "127.0.0.1", port: target.port },
      requestedBy: "test",
      port: daemon.port,
      requestId: randomBytes(9).toString("base64url"),
      ticket: randomBytes(32).toString("base64url"),
      ack,
    }),
    timeout: 5000,
  });
  assert.equal(response.status, 502);
  assert.match(response.body.toString("utf8"), /目标连接在握手期间已断开/);
  await waitFor(() => daemonClosed, { message: "目标在握手期间断开后 daemon socket 没有关闭" });
});

test("POST /tunnel 目标连不上时返回 502 且不连接 daemon", { timeout: 30000 }, async (t) => {
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  let daemonConnections = 0;
  const daemon = await startServer(() => {
    daemonConnections += 1;
  });
  t.after(() => closeServer(daemon.server));

  const closedPort = await freePort();
  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "tcp", host: "127.0.0.1", port: closedPort },
      port: daemon.port,
      requestId: randomBytes(9).toString("base64url"),
      ticket: randomBytes(32).toString("base64url"),
      ack: randomBytes(32).toString("base64url"),
    }),
    timeout: 5000,
  });
  assert.equal(response.status, 502);
  assert.match(response.body.toString("utf8"), /无法连接目标/);
  assert.equal(daemonConnections, 0);
});

test("POST /tunnel 支持 unix 目标", { timeout: 30000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows 不使用 unix socket 测试");
    return;
  }
  const home = await makeTempHome();
  const helper = startHelperProcess(home);
  t.after(async () => {
    helper.child.kill("SIGKILL");
    runHelper(home, "stop");
    await removeDir(home);
  });
  const ready = await waitForReady(home);

  const agentPath = path.join(home, "fake-agent.sock");
  const agentServer = net.createServer((socket) => {
    socket.on("data", (chunk) => socket.write(`agent:${chunk.toString("utf8")}`));
  });
  await new Promise((resolve, reject) => {
    agentServer.once("error", reject);
    agentServer.listen(agentPath, resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => agentServer.close(resolve));
  });

  const ack = randomBytes(32).toString("base64url");
  let daemonSocket = null;
  let buffered = Buffer.alloc(0);
  const daemon = await startServer((socket) => {
    daemonSocket = socket;
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length >= 32) {
        buffered = buffered.subarray(32);
        socket.write(Buffer.from(ack, "base64url"));
        socket.write("to-unix");
      }
    });
  });
  t.after(async () => {
    daemonSocket?.destroy();
    await closeServer(daemon.server);
  });

  const response = await httpRequest({
    port: ready.port,
    method: "POST",
    requestPath: "/tunnel",
    headers: {
      Authorization: `Bearer ${ready.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      target: { kind: "unix", path: agentPath },
      port: daemon.port,
      requestId: randomBytes(9).toString("base64url"),
      ticket: randomBytes(32).toString("base64url"),
      ack,
    }),
    timeout: 5000,
  });
  assert.equal(response.status, 200, response.body.toString("utf8"));
  await waitFor(() => buffered.toString("utf8").includes("agent:to-unix"), {
    message: "unix 目标没有转发数据",
  });
});

