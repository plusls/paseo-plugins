import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { openLinkTunnel, queryActiveClient } from "./.build/server/link-client.js";
import {
  makeHome,
  readExact,
  removeDir,
  startFakeLinkService,
} from "./harness.mjs";

const TARGET = { kind: "unix", path: "/tmp/client-agent.sock" };

async function makeLink(t, options = {}) {
  const home = await makeHome("cb-link-client-");
  t.after(() => removeDir(home));
  const service = await startFakeLinkService(home, options);
  t.after(() => service.close());
  return { home, service };
}

test("openLinkTunnel 发送目标并转发双向数据", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t);
  const socket = await openLinkTunnel({
    socketPath: service.socketPath,
    target: TARGET,
    clientId: "helper-a",
    requestedBy: "ssh-agent",
  });
  t.after(() => socket.destroy());

  assert.deepEqual(service.requests, [
    { target: TARGET, requestedBy: "ssh-agent", clientId: "helper-a" },
  ]);
  // 成功返回的 socket 处于暂停状态，避免调用方接管前丢数据；转发方需要 pipe 或 resume。
  socket.resume();
  socket.write("ping");
  const reply = await readExact(socket, "link:ping".length);
  assert.equal(reply.toString("utf8"), "link:ping");
});

test("openLinkTunnel 保留状态字节之后提前到达的数据", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t, { greeting: "early" });
  const socket = await openLinkTunnel({
    socketPath: service.socketPath,
    target: TARGET,
    requestedBy: "ssh-agent",
  });
  t.after(() => socket.destroy());

  socket.resume();
  const greeting = await readExact(socket, "early".length);
  assert.equal(greeting.toString("utf8"), "early");
});

test("openLinkTunnel 把错误状态转成异常", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t, { mode: "error", message: "目标拒绝了连接" });
  await assert.rejects(
    openLinkTunnel({
      socketPath: service.socketPath,
      target: TARGET,
      requestedBy: "ssh-agent",
    }),
    /目标拒绝了连接/,
  );
});

test("link service 不存在时 openLinkTunnel 拒绝", { timeout: 15000 }, async (t) => {
  const home = await makeHome("cb-link-client-");
  t.after(() => removeDir(home));
  const socketPath =
    process.platform === "win32"
      ? "\\\\.\\pipe\\ssh-agent-bridge-missing-test"
      : path.join(home, "missing.sock");

  await assert.rejects(
    openLinkTunnel({ socketPath, target: TARGET, requestedBy: "ssh-agent" }),
    /ENOENT|ECONNREFUSED|连接/,
  );
});

test("openLinkTunnel 在 abort 时取消握手", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t, { hold: true });
  const controller = new AbortController();
  const pending = openLinkTunnel({
    socketPath: service.socketPath,
    target: TARGET,
    requestedBy: "ssh-agent",
    signal: controller.signal,
  });
  const expectation = assert.rejects(pending, /连接已取消/);
  controller.abort();
  await expectation;
});

test("openLinkTunnel 超时后拒绝", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t, { hold: true });
  await assert.rejects(
    openLinkTunnel({
      socketPath: service.socketPath,
      target: TARGET,
      requestedBy: "ssh-agent",
      timeoutMs: 100,
    }),
    /超时/,
  );
});

test("openLinkTunnel 在 socket 关闭时拒绝", { timeout: 15000 }, async (t) => {
  const home = await makeHome("cb-link-client-");
  t.after(() => removeDir(home));
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\ssh-agent-bridge-close-${Date.now()}`
      : path.join(home, "close.sock");
  const server = net.createServer((socket) => {
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await assert.rejects(
    openLinkTunnel({ socketPath, target: TARGET, requestedBy: "ssh-agent" }),
    /已关闭连接|ECONNRESET|EPIPE/,
  );
});

test("queryActiveClient 返回活跃 client", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t, { activeClientId: "helper-a" });
  assert.equal(await queryActiveClient({ socketPath: service.socketPath }), "helper-a");
  assert.deepEqual(service.queries, [{ query: "active-client" }]);
  assert.deepEqual(service.requests, [], "查询不能变成 tunnel 请求");
});

test("queryActiveClient 返回 null 表示没有活跃 client", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t);
  assert.equal(await queryActiveClient({ socketPath: service.socketPath }), null);
});

test("queryActiveClient 把错误状态转成异常", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t, { mode: "error", message: "查询被拒绝" });
  await assert.rejects(
    queryActiveClient({ socketPath: service.socketPath }),
    /查询被拒绝/,
  );
});

test("queryActiveClient 超时后拒绝", { timeout: 15000 }, async (t) => {
  const { service } = await makeLink(t, { hold: true });
  await assert.rejects(
    queryActiveClient({ socketPath: service.socketPath, timeoutMs: 100 }),
    /超时/,
  );
});
