import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { createClientLink } from "./.build/server/link.js";
import { createLinkService } from "./.build/server/service.js";
import { delay, expiresIn, makeTempHome, removeDir, waitFor } from "./util.mjs";

const TARGET = { kind: "unix", path: "/tmp/fake-agent.sock" };

function createHarness() {
  const handlers = new Map();
  const link = createClientLink({
    handle(definition, handler) {
      handlers.set(definition.name, handler);
    },
  });
  return { handlers, link };
}

function subscribe(handlers, clientId) {
  const controller = new AbortController();
  const events = [];
  handlers.get("client-link.tunnel")(
    { clientId, helperVersion: "1", platform: "linux" },
    {
      push: (event) => {
        events.push(event);
        return Promise.resolve();
      },
      signal: controller.signal,
    },
  );
  return { events, controller };
}

async function lastTunnel(events) {
  return await waitFor(() => events.filter((event) => event.type === "tunnel").at(-1), {
    message: "没有收到 tunnel 事件",
  });
}

async function readExact(socket, length) {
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

/** 顺序读取 stream；比反复 once('data') 更适合先读状态再读转发数据。 */
function createReader(socket) {
  let buffered = Buffer.alloc(0);
  const waiters = [];
  function flush() {
    while (waiters.length > 0 && buffered.length >= waiters[0].length) {
      const waiter = waiters.shift();
      const value = buffered.subarray(0, waiter.length);
      buffered = buffered.subarray(waiter.length);
      waiter.resolve(value);
    }
  }
  socket.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    flush();
  });
  return {
    read(length) {
      return new Promise((resolve) => {
        waiters.push({ length, resolve });
        flush();
      });
    },
  };
}

async function pairTunnel(event) {
  // 半关闭要和真实 helper 一致，否则调用方发送 FIN 后测试 helper 会自动关闭写端。
  const socket = net.connect({ port: event.port, host: "127.0.0.1", allowHalfOpen: true });
  await once(socket, "connect");
  socket.write(Buffer.from(event.ticket, "base64url"));
  const ack = await readExact(socket, 32);
  assert.deepEqual(ack, Buffer.from(event.ack, "base64url"));
  socket.write(Buffer.from([1]));
  return socket;
}

function writeRequest(socket, request) {
  const body = Buffer.from(JSON.stringify(request));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  socket.write(Buffer.concat([header, body]));
}

async function readStatus(socket, reader) {
  const status = await reader.read(1);
  if (status[0] === 1) return { ok: true, message: "" };
  const length = (await reader.read(2)).readUInt16BE(0);
  const message = length > 0 ? (await reader.read(length)).toString("utf8") : "";
  return { ok: false, message };
}

async function readQuery(reader) {
  const status = await reader.read(1);
  const length = (await reader.read(2)).readUInt16BE(0);
  const body = length > 0 ? await reader.read(length) : Buffer.alloc(0);
  return { status: status[0], body: body.toString("utf8") };
}

async function startService(t, home) {
  const { handlers, link } = createHarness();
  const service = createLinkService(link, { home });
  link.setServicePath(service.socketPath);
  t.after(() => {
    service.close();
    link.close();
  });
  await service.ready;
  return { handlers, link, service };
}

async function connectApi(t, socketPath) {
  const socket = net.connect({ path: socketPath, allowHalfOpen: true });
  await once(socket, "connect");
  t.after(() => socket.destroy());
  return { socket, reader: createReader(socket) };
}

test("link service 查询按最后交互选出的活跃 client", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { handlers, service } = await startService(t, home);
  const c1 = subscribe(handlers, "c1");
  const c2 = subscribe(handlers, "c2");

  // 没有交互记录时返回最后订阅的 client。
  const first = await connectApi(t, service.socketPath);
  writeRequest(first.socket, { query: "active-client" });
  const firstResponse = await readQuery(first.reader);
  assert.equal(firstResponse.status, 1);
  assert.deepEqual(JSON.parse(firstResponse.body), { activeClientId: "c2" });

  handlers.get("client-link.touch")({ clientId: "c1" });
  const second = await connectApi(t, service.socketPath);
  writeRequest(second.socket, { query: "active-client" });
  const secondResponse = await readQuery(second.reader);
  assert.deepEqual(JSON.parse(secondResponse.body), { activeClientId: "c1" });

  c1.controller.abort();
  c2.controller.abort();
  const empty = await connectApi(t, service.socketPath);
  writeRequest(empty.socket, { query: "active-client" });
  const emptyResponse = await readQuery(empty.reader);
  assert.deepEqual(JSON.parse(emptyResponse.body), { activeClientId: null });
});

test("link service 通过活跃 client 建立双向通道", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { handlers, service } = await startService(t, home);
  const c1 = subscribe(handlers, "c1");
  const { socket, reader } = await connectApi(t, service.socketPath);

  writeRequest(socket, { target: TARGET, requestedBy: "test-plugin" });
  const event = await lastTunnel(c1.events);
  assert.deepEqual(event.target, TARGET);
  assert.equal(event.requestedBy, "test-plugin");

  const helper = await pairTunnel(event);
  t.after(() => helper.destroy());
  const status = await readStatus(socket, reader);
  assert.equal(status.ok, true);

  helper.write("from-helper");
  assert.equal((await reader.read("from-helper".length)).toString("utf8"), "from-helper");

  socket.write("from-caller");
  const [fromCaller] = await once(helper, "data");
  assert.equal(fromCaller.toString("utf8"), "from-caller");

  const snapshot = handlers.get("client-link.snapshot")({});
  assert.equal(snapshot.servicePath, service.socketPath);
  assert.equal(snapshot.recentTunnels[0].outcome, "connected");
  assert.equal(snapshot.recentTunnels[0].requestedBy, "test-plugin");
});

test("link service 按 clientId 把请求交给指定 client，不落到活跃 client", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { handlers, service } = await startService(t, home);
  const c1 = subscribe(handlers, "c1");
  const c2 = subscribe(handlers, "c2");

  const first = await connectApi(t, service.socketPath);
  writeRequest(first.socket, {
    target: TARGET,
    requestedBy: "test-plugin",
    clientId: "c1",
  });
  const event = await lastTunnel(c1.events);
  const helper = await pairTunnel(event);
  t.after(() => helper.destroy());
  assert.equal((await readStatus(first.socket, first.reader)).ok, true);
  assert.equal(
    c2.events.filter((item) => item.type === "tunnel").length,
    0,
    "显式 clientId 的请求不能落到活跃 client",
  );

  const second = await connectApi(t, service.socketPath);
  writeRequest(second.socket, {
    target: TARGET,
    requestedBy: "test-plugin",
    clientId: "missing",
  });
  const status = await readStatus(second.socket, second.reader);
  assert.equal(status.ok, false);
  assert.match(status.message, /目标 helper 的 Paseo 桌面客户端未连接/);
  assert.equal(c2.events.filter((item) => item.type === "tunnel").length, 0);
});

test("调用方半关闭写端后仍能收到 helper 的回复", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { handlers, service } = await startService(t, home);
  const c1 = subscribe(handlers, "c1");
  const { socket, reader } = await connectApi(t, service.socketPath);

  writeRequest(socket, { target: TARGET, requestedBy: "test-plugin" });
  const event = await lastTunnel(c1.events);
  const helper = await pairTunnel(event);
  t.after(() => helper.destroy());
  assert.equal((await readStatus(socket, reader)).ok, true);

  socket.write("from-caller");
  assert.equal((await once(helper, "data"))[0].toString("utf8"), "from-caller");

  const helperEnded = once(helper, "end");
  socket.end();
  await helperEnded;
  helper.write("after-fin");
  helper.end();
  assert.equal((await reader.read("after-fin".length)).toString("utf8"), "after-fin");
});

test("link service 拒绝无效请求且不推送 tunnel", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { handlers, service } = await startService(t, home);
  const c1 = subscribe(handlers, "c1");
  const { socket, reader } = await connectApi(t, service.socketPath);

  writeRequest(socket, { target: { kind: "bogus" }, requestedBy: "test-plugin" });
  const status = await readStatus(socket, reader);
  assert.equal(status.ok, false);
  assert.match(status.message, /link 请求无效/);

  await delay(100);
  assert.equal(c1.events.filter((event) => event.type === "tunnel").length, 0);
});

test("link service 在没有活跃 client 时返回错误", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { service } = await startService(t, home);
  const { socket, reader } = await connectApi(t, service.socketPath);

  writeRequest(socket, { target: TARGET, requestedBy: "test-plugin" });
  const status = await readStatus(socket, reader);
  assert.equal(status.ok, false);
  assert.match(status.message, /没有已连接的 Paseo 桌面客户端/);
});

test("link service 拒绝超过大小限制的请求", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { service } = await startService(t, home);
  const { socket, reader } = await connectApi(t, service.socketPath);

  const header = Buffer.alloc(4);
  header.writeUInt32BE(5000, 0);
  socket.write(header);
  const status = await readStatus(socket, reader);
  assert.equal(status.ok, false);
  assert.match(status.message, /link 请求大小无效/);
});

test("调用方在配对前断开时取消 tunnel 并记录失败", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { handlers, service } = await startService(t, home);
  const c1 = subscribe(handlers, "c1");
  const { socket } = await connectApi(t, service.socketPath);

  writeRequest(socket, { target: TARGET, requestedBy: "test-plugin" });
  await lastTunnel(c1.events);
  // 配对前的 FIN 被视为调用方放弃；配对后的 FIN 才是合法半关闭。
  socket.destroy();

  await waitFor(
    () => {
      const current = handlers.get("client-link.snapshot")({});
      return current.recentTunnels[0]?.outcome === "failed" ? current : null;
    },
    { message: "调用方断开后 tunnel 没有标记失败" },
  );
  const snapshot = handlers.get("client-link.snapshot")({});
  assert.match(snapshot.recentTunnels[0].error, /连接已取消/);
});

test("link service 目录是符号链接时拒绝启动且不改目标权限", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖符号链接");
    return;
  }
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const targetDir = path.join(home, "target");
  mkdirSync(targetDir, { mode: 0o755 });
  chmodSync(targetDir, 0o755);
  symlinkSync(targetDir, path.join(home, "client-bridge"), "dir");

  const { link } = createHarness();
  const service = createLinkService(link, { home });
  t.after(() => {
    service.close();
    link.close();
  });

  await assert.rejects(service.ready, /socket 目录不安全/);
  assert.equal(statSync(targetDir).mode & 0o777, 0o755);
});

test("link service 关闭后删除自己的 socket", { timeout: 15000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows 使用命名管道");
    return;
  }
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { service } = await startService(t, home);
  assert.equal(existsSync(service.socketPath), true);
  service.close();
  assert.equal(existsSync(service.socketPath), false);
});

test("同一路径上已有实例在监听时，后启动的实例启动失败且不影响前一个", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const first = await startService(t, home);
  // 同一目录用另一个插件 ID 装了第二份时就是这种情况：两个实例共用同一个 socket 路径。
  const second = createHarness();
  const secondService = createLinkService(second.link, { home });
  t.after(() => {
    secondService.close();
    second.link.close();
  });

  await assert.rejects(secondService.ready, /已经有另一个 daemon 的 link service 在监听/);
  secondService.close();

  // 后启动的实例退出时没有删除前一个实例的 socket，前一个实例照常应答。
  assert.equal(existsSync(first.service.socketPath), true);
  const { socket, reader } = await connectApi(t, first.service.socketPath);
  writeRequest(socket, { query: "active-client" });
  assert.equal((await readQuery(reader)).status, 1);
});

test("上一次异常退出留下的 socket 文件仍然可以被新实例清掉", { timeout: 15000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows 使用命名管道");
    return;
  }
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  mkdirSync(path.join(home, "client-bridge"), { recursive: true, mode: 0o700 });
  chmodSync(path.join(home, "client-bridge"), 0o700);
  const socketPath = path.join(home, "client-bridge", "link.sock");
  // 一个占着这个路径的子进程被 SIGKILL 后，socket 文件会留在磁盘上，就像 daemon 上次异常退出。
  const holder = spawn(
    process.execPath,
    [
      "-e",
      'require("node:net").createServer().listen(process.argv[1]); console.log("listening");',
      socketPath,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => holder.kill("SIGKILL"));
  await once(holder.stdout, "data");
  await waitFor(() => existsSync(socketPath), { message: "子进程没有创建 socket 文件" });
  holder.kill("SIGKILL");
  await once(holder, "exit");
  assert.equal(existsSync(socketPath), true);

  const { service } = await startService(t, home);
  assert.equal(service.socketPath, socketPath);
  const { socket, reader } = await connectApi(t, socketPath);
  writeRequest(socket, { query: "active-client" });
  assert.equal((await readQuery(reader)).status, 1);
});

test("一次性应答发完后服务端关闭连接，不等调用方先关", { timeout: 15000 }, async (t) => {
  const home = await makeTempHome("cb-service-");
  t.after(() => removeDir(home));
  const { service } = await startService(t, home);
  // connectApi 的连接保持半开：收到应答后调用方不会自动关闭自己这一侧。
  const { socket, reader } = await connectApi(t, service.socketPath);
  socket.on("error", () => {});

  writeRequest(socket, { query: "active-client" });
  assert.equal((await readQuery(reader)).status, 1);

  // 服务端如果只是半关闭，调用方再写多少都会被一个已经答完的连接悄悄收下；彻底关闭后写入会以 RST 收场。
  const closed = new Promise((resolve) => socket.once("close", () => resolve(true)));
  socket.write("late");
  assert.equal(await Promise.race([closed, expiresIn(2_000)]), true, "应答发完后服务端没有关闭连接");
});
