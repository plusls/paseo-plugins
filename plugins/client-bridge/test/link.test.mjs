import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import test from "node:test";
import { setImmediate } from "node:timers";
import { createClientLink } from "./.build/server/link.js";
import { delay, waitFor } from "./util.mjs";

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

function clientInput(clientId) {
  return {
    clientId,
    helperVersion: "1",
    platform: "linux",
  };
}

function subscribe(handlers, input, { hangPush = false } = {}) {
  const controller = new AbortController();
  const events = [];
  handlers.get("client-link.tunnel")(input, {
    push: (event) => {
      events.push(event);
      return hangPush ? new Promise(() => {}) : Promise.resolve();
    },
    signal: controller.signal,
  });
  return { events, controller };
}

async function lastTunnel(events) {
  return await waitFor(() => events.filter((event) => event.type === "tunnel").at(-1), {
    message: "没有收到 tunnel 事件",
  });
}

/** mock timers 打开后 waitFor 的 setTimeout 不会自己走；用 setImmediate 推进真实 I/O。 */
async function lastTunnelWithImmediate(events) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const event = events.filter((item) => item.type === "tunnel").at(-1);
    if (event) return event;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("没有收到 tunnel 事件");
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

async function pairTunnel(event, extra = null) {
  const socket = net.connect(event.port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(Buffer.from(event.ticket, "base64url"));
  const ack = await readExact(socket, 32);
  assert.deepEqual(ack, Buffer.from(event.ack, "base64url"));
  // ack 之后、转发数据之前，helper 要先确认握手完成。
  socket.write(Buffer.from([1]));
  if (extra) socket.write(extra);
  return socket;
}

function snapshot(handlers) {
  return handlers.get("client-link.snapshot")({});
}

function touch(handlers, clientId) {
  return handlers.get("client-link.touch")({ clientId });
}

test("订阅注册 client、广播状态并出现在 snapshot", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));

  const status = await waitFor(() => c1.events.find((event) => event.type === "status"), {
    message: "没有收到 status 事件",
  });
  assert.equal(status.activeClientId, "c1");
  assert.equal(status.clients.length, 1);
  assert.equal(status.clients[0].lastInteractionAt, null);
  assert.ok(!Number.isNaN(Date.parse(status.clients[0].connectedAt)));

  link.setServicePath("/tmp/paseo-client-bridge/link.sock");
  const current = snapshot(handlers);
  assert.equal(current.activeClientId, "c1");
  assert.equal(current.clients.length, 1);
  assert.deepEqual(current.recentTunnels, []);
  assert.equal(current.servicePath, "/tmp/paseo-client-bridge/link.sock");
});

test("活跃 client 按最后一次交互选择，重连保留交互时间", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));
  const c2 = subscribe(handlers, clientInput("c2"));
  // 没有交互记录时仍按订阅顺序选最后一个。
  assert.equal(snapshot(handlers).activeClientId, "c2");

  assert.deepEqual(touch(handlers, "c1"), { accepted: true });
  assert.equal(snapshot(handlers).activeClientId, "c1");
  const firstInteraction = snapshot(handlers).clients.find(
    (client) => client.clientId === "c1",
  ).lastInteractionAt;
  assert.ok(Number.isInteger(firstInteraction));

  await delay(5);
  c1.controller.abort();
  const c1Again = subscribe(handlers, clientInput("c1"));
  // helper 重连不能把活跃 client 切回 c2，也不能丢掉之前的交互时间。
  assert.equal(snapshot(handlers).activeClientId, "c1");
  assert.equal(
    snapshot(handlers).clients.find((client) => client.clientId === "c1").lastInteractionAt,
    firstInteraction,
  );

  await delay(5);
  assert.deepEqual(touch(handlers, "c2"), { accepted: true });
  assert.equal(snapshot(handlers).activeClientId, "c2");

  c2.controller.abort();
  assert.equal(snapshot(handlers).activeClientId, "c1");
  assert.deepEqual(touch(handlers, "missing"), { accepted: false });
  c1Again.controller.abort();
});

test("ticket 配对成功后双向转发，并保留 ticket 后的额外字节", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    link.close();
  });
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET, { requestedBy: "ssh-agent" });
  const event = await lastTunnel(c1.events);
  assert.deepEqual(event.target, TARGET);
  assert.equal(event.requestedBy, "ssh-agent");
  assert.equal(Buffer.from(event.ticket, "base64url").length, 32);
  assert.equal(Buffer.from(event.ack, "base64url").length, 32);
  assert.equal(typeof event.port, "number");

  const helper = await pairTunnel(event, Buffer.from("early"));
  sockets.push(helper);
  const daemon = await pending;
  sockets.push(daemon);

  const earlyData = once(daemon, "data");
  daemon.resume();
  const early = await earlyData;
  assert.equal(early[0].toString("utf8"), "early");

  const fromHelper = once(helper, "data");
  daemon.write("pong");
  const [pong] = await fromHelper;
  assert.equal(pong.toString("utf8"), "pong");

  const current = snapshot(handlers);
  assert.equal(current.recentTunnels.length, 1);
  assert.equal(current.recentTunnels[0].outcome, "connected");
  assert.equal(current.recentTunnels[0].requestedBy, "ssh-agent");
  assert.equal(current.recentTunnels[0].clientId, "c1");
});

test("helper 只发 ticket 不确认握手时，连接在断开前不算成功", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  const event = await lastTunnel(c1.events);
  const helper = net.connect(event.port, "127.0.0.1");
  t.after(() => helper.destroy());
  await once(helper, "connect");
  helper.write(Buffer.from(event.ticket, "base64url"));
  const ack = await readExact(helper, 32);
  assert.deepEqual(ack, Buffer.from(event.ack, "base64url"));

  setTimeout(() => helper.destroy(), 50);
  await assert.rejects(pending, /确认握手前断开/);
});

test("helper 确认字节不对时拒绝连接", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  const event = await lastTunnel(c1.events);
  const helper = net.connect(event.port, "127.0.0.1");
  t.after(() => helper.destroy());
  await once(helper, "connect");
  helper.write(Buffer.from(event.ticket, "base64url"));
  await readExact(helper, 32);
  helper.write(Buffer.from([2]));

  await assert.rejects(pending, /未确认 daemon 握手/);
});

test("client-link.fail 拒绝等待中的连接并记录失败", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    link.close();
  });
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  const event = await lastTunnel(c1.events);
  const fail = handlers.get("client-link.fail");

  assert.deepEqual(fail({ requestId: event.requestId, message: "helper 拒绝连接" }), {
    rejected: true,
  });
  await assert.rejects(pending, /helper 拒绝连接/);
  // 未知 requestId 仍然不处理；同一 requestId 的迟到上报由下面的用例覆盖。
  assert.deepEqual(fail({ requestId: "unknown", message: "无关上报" }), { rejected: false });

  const current = snapshot(handlers);
  assert.equal(current.recentTunnels[0].outcome, "failed");
  assert.equal(current.recentTunnels[0].error, "helper 拒绝连接");
});

test("helper 失败上报在提高后的超时窗口内到达时落到 pending", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  const event = await lastTunnelWithImmediate(c1.events);
  // 旧实现 3 秒就超时；推进 9 秒后仍应该在等 helper。
  t.mock.timers.tick(9_000);
  assert.deepEqual(
    handlers.get("client-link.fail")({
      requestId: event.requestId,
      message: "host 代理握手超时",
    }),
    { rejected: true },
  );
  await assert.rejects(pending, /host 代理握手超时/);

  const current = snapshot(handlers);
  assert.equal(current.recentTunnels[0].outcome, "failed");
  assert.equal(current.recentTunnels[0].error, "host 代理握手超时");
});

test("迟到的 client-link.fail 补写审计并写日志", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "error", () => {});
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  const event = await lastTunnelWithImmediate(c1.events);
  t.mock.timers.tick(10_000);
  await assert.rejects(pending, /等待 helper 连接超时/);

  assert.deepEqual(
    handlers.get("client-link.fail")({
      requestId: event.requestId,
      message: "host 代理拒绝连接 daemon：SOCKS5 返回码 5",
    }),
    { rejected: false },
  );
  const current = snapshot(handlers);
  assert.equal(current.recentTunnels[0].outcome, "failed");
  assert.match(current.recentTunnels[0].error, /等待 helper 连接超时/);
  assert.match(current.recentTunnels[0].error, /SOCKS5 返回码 5/);
  const logged = console.error.mock.calls.some((call) =>
    call.arguments.some((argument) => String(argument).includes("SOCKS5 返回码 5")),
  );
  assert.equal(logged, true, "迟到失败没有写 daemon 日志");
});

test("没有订阅者时 connect 直接失败", { timeout: 15000 }, async (t) => {
  const { link } = createHarness();
  t.after(() => link.close());
  await assert.rejects(link.connect(TARGET), /没有已连接的 Paseo 桌面客户端/);
});

test("abort signal 在推送 tunnel 前取消连接", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));

  const controller = new AbortController();
  const pending = link.connect(TARGET, { signal: controller.signal });
  const expectation = assert.rejects(pending, /连接已取消/);
  controller.abort();
  await expectation;

  assert.equal(
    c1.events.filter((event) => event.type === "tunnel").length,
    0,
    "已经取消的连接不应该再推送给客户端",
  );
  const current = snapshot(handlers);
  assert.equal(current.recentTunnels[0].outcome, "failed");
  assert.match(current.recentTunnels[0].error, /连接已取消/);
});

test("订阅在 listener 就绪前断开时直接拒绝，不推送 tunnel", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  c1.controller.abort();
  await assert.rejects(pending, /客户端已断开/);
  assert.equal(
    c1.events.filter((event) => event.type === "tunnel").length,
    0,
    "订阅已经断开，不应该再推送 tunnel",
  );
});

test("push 不返回时 helper 配对后 connect 仍然完成", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    link.close();
  });
  const c1 = subscribe(handlers, clientInput("c1"), { hangPush: true });

  const pending = link.connect(TARGET);
  const event = await lastTunnel(c1.events);
  const helper = await pairTunnel(event);
  sockets.push(helper);
  const daemon = await pending;
  sockets.push(daemon);
  assert.equal(daemon.destroyed, false);
});

test("订阅断开时拒绝该 client 的 pending 连接", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  const event = await lastTunnel(c1.events);
  assert.ok(event);
  const expectation = assert.rejects(pending, /客户端已断开/);
  c1.controller.abort();
  await expectation;

  const current = snapshot(handlers);
  assert.equal(current.activeClientId, null);
  assert.equal(current.clients.length, 0);
});

test("同一 helper 的多个窗口同时订阅时，当前订阅的窗口断开后由仍在线的窗口接替", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  // Paseo 每个窗口各加载一份插件 client，它们读同一份 ready.json，用同一个 helperId 订阅。
  const firstWindow = subscribe(handlers, clientInput("c1"));
  const secondWindow = subscribe(handlers, clientInput("c1"));
  assert.equal(snapshot(handlers).activeClientId, "c1");
  assert.equal(snapshot(handlers).clients.length, 1, "同一个 helperId 的多个窗口只算一个 client");
  assert.equal(secondWindow.events.at(-1).clients.length, 1, "推送的状态里也只算一个 client");
  assert.deepEqual(touch(handlers, "c1"), { accepted: true });

  // tunnel 请求只交给后订阅的窗口；它断开时还没配对的请求失败，先订阅的窗口接替成当前订阅者。
  const pending = link.connect(TARGET);
  await lastTunnel(secondWindow.events);
  assert.equal(firstWindow.events.filter((event) => event.type === "tunnel").length, 0);
  const seen = firstWindow.events.length;
  secondWindow.controller.abort();
  await assert.rejects(pending, /客户端已断开/);

  assert.equal(firstWindow.events.length, seen + 1, "接替时只广播一次状态");
  const status = firstWindow.events.at(-1);
  assert.equal(status.type, "status");
  assert.equal(status.activeClientId, "c1");
  assert.equal(status.clients.length, 1);
  assert.ok(
    Number.isInteger(status.clients[0].lastInteractionAt),
    "接替的窗口沿用这个 helperId 的交互记录",
  );

  const next = link.connect(TARGET);
  const event = await lastTunnel(firstWindow.events);
  handlers.get("client-link.fail")({ requestId: event.requestId });
  await assert.rejects(next, /客户端未能建立 tunnel/);

  // 不是当前订阅者的窗口断开时，当前订阅者不受影响：进行中的请求不被打断，状态也不重新广播。
  // 显式带上 clientId 的请求同样交给当前订阅的窗口。
  const thirdWindow = subscribe(handlers, clientInput("c1"));
  const inflight = link.connect(TARGET, { clientId: "c1" });
  const inflightEvent = await lastTunnel(thirdWindow.events);
  const seenByThird = thirdWindow.events.length;
  firstWindow.controller.abort();
  assert.equal(thirdWindow.events.length, seenByThird, "排在前面的窗口断开不应该触发广播");
  assert.equal(snapshot(handlers).activeClientId, "c1");
  assert.equal(snapshot(handlers).clients.length, 1);
  assert.deepEqual(touch(handlers, "c1"), { accepted: true });
  handlers.get("client-link.fail")({ requestId: inflightEvent.requestId });
  await assert.rejects(inflight, /客户端未能建立 tunnel/);

  thirdWindow.controller.abort();
  assert.equal(snapshot(handlers).activeClientId, null);
  assert.equal(snapshot(handlers).clients.length, 0);
  assert.deepEqual(touch(handlers, "c1"), { accepted: false });
});

test("同一 client 重新订阅会取消旧连接", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const first = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  await lastTunnel(first.events);
  const expectation = assert.rejects(pending, /重新订阅/);
  const second = subscribe(handlers, clientInput("c1"));
  await expectation;

  const current = snapshot(handlers);
  assert.equal(current.activeClientId, "c1");
  assert.equal(current.clients.length, 1);
  assert.ok(second.events.some((event) => event.type === "status"));
});

test("新订阅成为活跃 client，显式 clientId 仍可指定旧 client", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  t.after(() => link.close());
  const c1 = subscribe(handlers, clientInput("c1"));
  await waitFor(() => c1.events.find((event) => event.type === "status"));

  const c2 = subscribe(handlers, clientInput("c2"));
  const status = await waitFor(
    () => c2.events.filter((event) => event.type === "status").at(-1),
    { message: "新 client 没有收到状态" },
  );
  assert.equal(status.activeClientId, "c2");
  assert.equal(status.clients.length, 2);

  const pending = link.connect(TARGET, { clientId: "c1" });
  const event = await lastTunnel(c1.events);
  assert.ok(event);
  assert.equal(
    c2.events.filter((item) => item.type === "tunnel").length,
    0,
    "显式 clientId 的事件不应该发给活跃 client",
  );
  handlers.get("client-link.fail")({ requestId: event.requestId });
  await assert.rejects(pending, /客户端未能建立 tunnel/);
});

test("无效 ticket 的连接被直接断开", { timeout: 15000 }, async (t) => {
  const { handlers, link } = createHarness();
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    link.close();
  });
  const c1 = subscribe(handlers, clientInput("c1"));

  const pending = link.connect(TARGET);
  const event = await lastTunnel(c1.events);
  const helper = net.connect(event.port, "127.0.0.1");
  sockets.push(helper);
  await once(helper, "connect");
  helper.write(Buffer.alloc(32));
  await once(helper, "close");

  handlers.get("client-link.fail")({ requestId: event.requestId, message: "测试收尾" });
  await assert.rejects(pending, /测试收尾/);
});

test("close 拒绝所有等待中的连接并停止 listener", { timeout: 15000 }, async () => {
  const { handlers, link } = createHarness();
  const c1 = subscribe(handlers, clientInput("c1"));
  const pending = link.connect(TARGET);
  await lastTunnel(c1.events);

  const expectation = assert.rejects(pending, /client-bridge 已停止/);
  link.close();
  await expectation;
  await assert.rejects(link.connect(TARGET), /client-bridge 已停止/);
});
