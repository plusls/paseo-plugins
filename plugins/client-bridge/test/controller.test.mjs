import assert from "node:assert/strict";
import test from "node:test";
import {
  getBridgeState,
  startClientBridge,
} from "./.build/client/controller.js";
import { HELPER_PROTOCOL_VERSION } from "./.build/shared/link.js";
import { delay, waitFor } from "./util.mjs";

const READY_TOKEN = "A".repeat(43);

function makeReady(overrides = {}) {
  return {
    version: HELPER_PROTOCOL_VERSION,
    port: 4321,
    pid: 1234,
    token: READY_TOKEN,
    helperId: "helper-a",
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

function tunnelEvent(requestId) {
  return {
    type: "tunnel",
    requestId,
    target: { kind: "unix", path: "/tmp/agent.sock" },
    requestedBy: "test",
    port: 5555,
    ticket: Buffer.alloc(32, 1).toString("base64url"),
    ack: Buffer.alloc(32, 2).toString("base64url"),
  };
}

function createFakeClient() {
  const subscribes = [];
  const failures = [];
  const rpcs = [];
  const context = {
    rpc(contract, input) {
      rpcs.push({ name: contract.name, input });
      if (contract.name === "client-link.fail") failures.push(input);
      return Promise.resolve(
        contract.name === "client-link.touch" ? { accepted: true } : { rejected: true },
      );
    },
    subscribe(_contract, input, onEvent, options) {
      const record = {
        input,
        onEvent,
        options,
        released: false,
      };
      let resolveReady;
      const ready = new Promise((resolve) => {
        resolveReady = resolve;
      });
      record.resolveReady = resolveReady;
      record.handle = {
        ready,
        release: async () => {
          record.released = true;
        },
      };
      subscribes.push(record);
      // 模拟 daemon 立刻确认订阅。
      Promise.resolve().then(() => resolveReady());
      return record.handle;
    },
  };
  return { context, subscribes, failures, rpcs };
}

/** daemon 一直拒绝订阅：按 Paseo 的实际顺序，先让 handle.ready reject，再同步回调 onClosed。 */
function createRejectingClient() {
  const subscribes = [];
  const context = {
    rpc() {
      return Promise.resolve({ accepted: true, rejected: true });
    },
    subscribe(_contract, input, _onEvent, options) {
      const record = { input, options, released: false };
      let rejectReady;
      const ready = new Promise((_resolve, reject) => {
        rejectReady = reject;
      });
      record.handle = {
        ready,
        release: async () => {
          record.released = true;
        },
      };
      subscribes.push(record);
      Promise.resolve().then(() => {
        const error = new Error("daemon 拒绝了订阅");
        rejectReady(error);
        options.onClosed({ error });
      });
      return record.handle;
    },
  };
  return { context, subscribes };
}

function createEnv(overrides = {}) {
  const settings = {
    desktop: true,
    platform: "linux",
    ready: makeReady(),
    health: null,
    tunnel: null,
    hostProxy: null,
    maintainHostProxy: async () => ({ state: "not-needed" }),
    ...overrides,
  };
  const activity = [];
  const maintainCalls = [];
  const maintainOptions = [];
  const env = {
    desktopAvailable: () => settings.desktop,
    platform: () => settings.platform,
    readReady: async () => settings.ready,
    getProblem: () => null,
    readHostProxy: async () => settings.hostProxy,
    subscribeActivity: (listener) => {
      activity.push(listener);
      return () => {
        const index = activity.indexOf(listener);
        if (index >= 0) activity.splice(index, 1);
      };
    },
    maintainHostProxy: async (options) => {
      maintainCalls.push(Date.now());
      maintainOptions.push(options);
      return await settings.maintainHostProxy(options);
    },
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return settings.health ? settings.health() : jsonResponse({ ok: true });
      }
      return settings.tunnel ? settings.tunnel(init) : jsonResponse({ ok: true });
    },
  };
  return { env, settings, activity, maintainCalls, maintainOptions };
}

test("helper 健康时注册订阅，停止时释放", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv();
  const stop = startClientBridge(fake.context, env);
  t.after(stop);

  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "没有建立订阅",
  });
  const state = getBridgeState();
  assert.equal(state.phase, "ready");
  assert.equal(state.helper.port, settings.ready.port);
  assert.equal("token" in state.helper, false, "状态里不能暴露 helper token");

  const record = fake.subscribes[0];
  assert.equal(record.input.helperVersion, String(HELPER_PROTOCOL_VERSION));
  assert.equal(record.input.platform, "linux");
  assert.equal(typeof record.input.clientId, "string");

  stop();
  assert.equal(record.released, true);
  assert.equal(getBridgeState().subscribed, false);
});

test("用户交互按节流上报活跃 client", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, activity } = createEnv();
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "没有建立订阅",
  });
  assert.equal(activity.length, 1, "controller 应安装一个活动监听");
  assert.equal(
    fake.rpcs.filter((rpc) => rpc.name === "client-link.touch").length,
    0,
    "订阅建立本身不算用户交互",
  );

  activity[0]();
  activity[0]();
  await waitFor(
    () => fake.rpcs.filter((rpc) => rpc.name === "client-link.touch").length === 1,
    { message: "没有上报用户交互" },
  );
  const touch = fake.rpcs.find((rpc) => rpc.name === "client-link.touch");
  assert.equal(touch.input.clientId, "helper-a");
});

test("helper 协议版本不匹配时不订阅并提示 restart", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env } = createEnv({ ready: makeReady({ version: HELPER_PROTOCOL_VERSION - 1 }) });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);

  await waitFor(() => /协议版本/.test(getBridgeState().problem ?? ""), {
    message: "没有提示协议版本不匹配",
  });
  assert.equal(getBridgeState().phase, "waiting-helper");
  assert.match(getBridgeState().problem, /restart/);
  assert.equal(fake.subscribes.length, 0);
});

test("tunnel 请求失败时释放订阅并上报", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv({
    hostProxy: { socksPort: null, status: "reconnecting", error: "owner 校验失败" },
    maintainHostProxy: async () => ({ state: "ready", socksPort: 41234 }),
    tunnel: () => {
      throw new Error("connection refused");
    },
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "没有建立订阅",
  });

  // 让后续 reconcile 找不到 helper，避免释放后立刻用同一个 helper 重新订阅。
  settings.ready = null;
  fake.subscribes[0].onEvent(tunnelEvent("request-1"));

  await waitFor(() => fake.failures.length === 1, { message: "没有上报 tunnel 失败" });
  assert.equal(fake.failures[0].requestId, "request-1");
  assert.match(fake.failures[0].message, /connection refused/);
  assert.match(fake.failures[0].message, /status=reconnecting/);
  assert.match(fake.failures[0].message, /owner 校验失败/);
  await waitFor(() => fake.subscribes[0].released, { message: "helper 失败后没有释放订阅" });
  await waitFor(() => getBridgeState().phase === "waiting-helper", {
    message: "helper 失败后状态没有回到 waiting-helper",
  });
  assert.equal(getBridgeState().subscribed, false);
});

test("tunnel 返回 502 时保留订阅，403 时释放订阅", { timeout: 15000 }, async (t) => {
  let tunnelStatus = 502;
  const fake = createFakeClient();
  const { env, settings } = createEnv({
    tunnel: () =>
      jsonResponse({ error: "无法连接目标" }, tunnelStatus),
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "没有建立订阅",
  });
  const record = fake.subscribes[0];

  record.onEvent(tunnelEvent("request-502"));
  await waitFor(() => fake.failures.length === 1, { message: "502 没有上报失败" });
  assert.match(fake.failures[0].message, /502/);
  assert.equal(record.released, false, "502 只说明目标不可达，不能释放订阅");
  assert.equal(getBridgeState().subscribed, true);

  tunnelStatus = 403;
  settings.ready = null;
  record.onEvent(tunnelEvent("request-403"));
  await waitFor(() => fake.failures.length === 2, { message: "403 没有上报失败" });
  assert.match(fake.failures[1].message, /403/);
  await waitFor(() => record.released, { message: "403 后没有释放订阅" });
  assert.equal(getBridgeState().subscribed, false);
});

test("host 代理可用时每次 tunnel 都带上本地 SOCKS5 端口", { timeout: 15000 }, async (t) => {
  const bodies = [];
  const fake = createFakeClient();
  const { env, settings } = createEnv({
    maintainHostProxy: async () => ({ state: "ready", socksPort: 41234 }),
    tunnel: (init) => {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ ok: true });
    },
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "没有建立订阅",
  });
  const record = fake.subscribes[0];

  record.onEvent(tunnelEvent("request-direct"));
  await waitFor(() => bodies.length === 1, { message: "helper 没有收到直连请求" });
  assert.equal(bodies[0].socksPort, null);
  assert.equal(bodies[0].port, 5555);

  // 自动检查拉起代理后，每次 tunnel 都要重新读端口。
  settings.hostProxy = { socksPort: 41234, status: "ready", error: null };
  record.onEvent(tunnelEvent("request-proxy"));
  await waitFor(() => bodies.length === 2, { message: "helper 没有收到代理请求" });
  assert.equal(bodies[1].socksPort, 41234);
});

test("自动检查判定本机直连后，tunnel 不再带上残留的 SOCKS5 端口", { timeout: 15000 }, async (t) => {
  const bodies = [];
  const fake = createFakeClient();
  const { env } = createEnv({
    // host 已经切回本机连接：主进程里旧的代理条目还留着端口，但默认的自动检查结论是 not-needed。
    hostProxy: { socksPort: 41234, status: "reconnecting", error: null },
    tunnel: (init) => {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ ok: true });
    },
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(
    () => getBridgeState().subscribed && fake.subscribes.length === 1 && getBridgeState().hostProxy,
    { message: "没有建立订阅或没有完成 host 代理检查" },
  );

  fake.subscribes[0].onEvent(tunnelEvent("request-local"));
  await waitFor(() => bodies.length === 1, { message: "helper 没有收到请求" });
  assert.equal(bodies[0].socksPort, null, "本机直连的 host 应该让 helper 直接连 loopback");
});

test("host 代理状态为 error 时仍尝试并上报代理错误", { timeout: 15000 }, async (t) => {
  const bodies = [];
  const fake = createFakeClient();
  const { env } = createEnv({
    hostProxy: { socksPort: 41234, status: "error", error: "SOCKS5 连接被拒绝" },
    maintainHostProxy: async () => ({ state: "error", message: "SOCKS5 连接被拒绝" }),
    tunnel: (init) => {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ error: "无法通过客户端 host 代理连接 daemon：socket closed" }, 502);
    },
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "没有建立订阅",
  });

  fake.subscribes[0].onEvent(tunnelEvent("request-proxy-error"));
  await waitFor(() => fake.failures.length === 1, { message: "没有上报 tunnel 失败" });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].socksPort, 41234, "status 为 error 时仍应带上端口尝试");
  assert.match(fake.failures[0].message, /helper 返回 502/);
  assert.match(fake.failures[0].message, /status=error/);
  assert.match(fake.failures[0].message, /SOCKS5 连接被拒绝/);
});

test("旧订阅的关闭回调不清掉新订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv();
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "没有建立订阅",
  });
  const first = fake.subscribes[0];

  // helper 重启后 token 和端口都会变，需要建立新订阅。
  settings.ready = makeReady({ port: 4322, token: "B".repeat(43) });
  first.options.onClosed({});
  await waitFor(
    () => fake.subscribes.length === 2 && getBridgeState().subscribed,
    { message: "没有建立新订阅" },
  );
  const second = fake.subscribes[1];
  assert.notEqual(second, first);

  first.options.onClosed({ error: new Error("旧订阅关闭") });
  await delay(100);
  assert.equal(getBridgeState().subscribed, true);
  assert.equal(second.released, false);
});

test("helper 未运行时也会检查 host 代理，结论进入状态", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, maintainCalls } = createEnv({
    ready: null,
    maintainHostProxy: async () => ({ state: "ready", socksPort: 41234 }),
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);

  await waitFor(
    () => getBridgeState().phase === "waiting-helper" && getBridgeState().hostProxy !== null,
    { message: "没有记录 host 代理检查结论" },
  );
  assert.deepEqual(getBridgeState().hostProxy, { state: "ready", socksPort: 41234 });
  assert.equal(maintainCalls.length, 1, "第一轮轮询应检查一次 host 代理");
  assert.equal(fake.subscribes.length, 0);
});

test("后续每一轮轮询都会重新检查 host 代理", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings, maintainCalls } = createEnv({
    maintainHostProxy: async () => ({
      state: "waiting",
      message: "host 未在线，上线后会自动启动 host 代理",
    }),
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(
    () => getBridgeState().subscribed && getBridgeState().hostProxy?.state === "waiting",
    { message: "没有记录 host 代理等待状态" },
  );

  settings.maintainHostProxy = async () => ({ state: "ready", socksPort: 41234 });
  // 订阅的关闭回调会立即触发下一轮轮询，不用等 5 秒的定时器。
  fake.subscribes[0].options.onClosed({});
  await waitFor(
    () =>
      maintainCalls.length === 2 &&
      getBridgeState().subscribed &&
      getBridgeState().hostProxy?.state === "ready",
    { message: "下一轮没有重新检查 host 代理" },
  );
  assert.deepEqual(getBridgeState().hostProxy, { state: "ready", socksPort: 41234 });
});

test("host 代理检查很慢时不拖住 helper 的健康检查和订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  let finishCheck;
  const { env, maintainCalls } = createEnv({
    // ensureHostProxy 要等桌面端把 tunnel 建好才返回，期间 ticket 申请和连接各有超时。
    maintainHostProxy: () =>
      new Promise((resolve) => {
        finishCheck = resolve;
      }),
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);

  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "helper 检查被 host 代理检查拖住了",
  });
  assert.equal(maintainCalls.length, 1);
  assert.equal(getBridgeState().hostProxy, null, "检查还没结束时不提前下结论");

  finishCheck({ state: "ready", socksPort: 41234 });
  await waitFor(() => getBridgeState().hostProxy !== null, {
    message: "检查完成后没有记录结论",
  });
  assert.deepEqual(getBridgeState().hostProxy, { state: "ready", socksPort: 41234 });
});

test("插件停止后才返回的 host 代理检查结果不写入状态", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  let finishCheck;
  const { env, maintainOptions } = createEnv({
    ready: null,
    maintainHostProxy: () =>
      new Promise((resolve) => {
        finishCheck = resolve;
      }),
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(() => getBridgeState().phase === "waiting-helper" && fake.subscribes.length === 0, {
    message: "第一轮没有完成",
  });
  await waitFor(() => finishCheck !== undefined, { message: "没有开始 host 代理检查" });
  const before = getBridgeState();
  const { signal } = maintainOptions[0];
  assert.equal(signal.aborted, false);

  stop();
  // 退出清理紧接着会释放 host 代理；还在跑的检查要看到这个信号，放弃 ensure，否则会把代理重新建出来。
  assert.equal(signal.aborted, true, "停止时要通知还在跑的检查");
  finishCheck({ state: "ready", socksPort: 41234 });
  await delay(50);
  assert.equal(getBridgeState(), before, "停止后的迟到结果不应改动共享状态");
});

test("非桌面客户端不检查 host 代理并说明原因", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, maintainCalls } = createEnv({ desktop: false });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);

  await waitFor(
    () => getBridgeState().phase === "unsupported" && getBridgeState().hostProxy !== null,
    { message: "没有给出 host 代理不可用的说明" },
  );
  assert.deepEqual(getBridgeState().hostProxy, {
    state: "unsupported",
    message: "只在 Paseo 桌面应用中可用",
  });
  assert.equal(maintainCalls.length, 0);
});

test("旧 helper 的失败响应不释放新 helper 的订阅", { timeout: 15000 }, async (t) => {
  let finishTunnel;
  const fake = createFakeClient();
  const { env, settings } = createEnv({
    // tunnel 请求挂起，模拟 helper 很久才回 401。
    tunnel: () =>
      new Promise((resolve) => {
        finishTunnel = resolve;
      }),
  });
  const stop = startClientBridge(fake.context, env);
  t.after(stop);
  await waitFor(() => getBridgeState().subscribed && fake.subscribes.length === 1, {
    message: "没有建立订阅",
  });
  const oldHelper = fake.subscribes[0];

  oldHelper.onEvent(tunnelEvent("request-slow"));
  await waitFor(() => finishTunnel !== undefined, { message: "helper 没有收到 tunnel 请求" });

  // 请求还没返回时 helper 重启了，轮询换上了新的 ready 并建立新订阅。
  settings.ready = makeReady({ port: 4322, token: "B".repeat(43) });
  settings.tunnel = () => jsonResponse({ error: "unauthorized" }, 401);
  oldHelper.options.onClosed({});
  await waitFor(
    () =>
      fake.subscribes.length === 2 &&
      getBridgeState().subscribed &&
      getBridgeState().helper?.port === 4322,
    { message: "没有换上新 helper 的订阅" },
  );
  const newHelper = fake.subscribes[1];

  finishTunnel(jsonResponse({ error: "unauthorized" }, 401));
  await waitFor(() => fake.failures.length === 1, { message: "没有上报旧请求的失败" });
  await delay(50);
  assert.equal(newHelper.released, false, "旧请求的 401 不能释放新 helper 的订阅");
  assert.equal(getBridgeState().subscribed, true);
  assert.equal(getBridgeState().helper?.port, 4322);
});

test("订阅一直被拒绝时等下一轮轮询再试，不会立刻重连", { timeout: 15000 }, async (t) => {
  const fake = createRejectingClient();
  const { env } = createEnv();
  // 这里的轮询间隔是 controller 固定的 5 秒，观察窗口远小于它，期间不应出现第二次订阅。
  const stop = startClientBridge(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1 && /订阅失败/.test(getBridgeState().problem ?? ""), {
    message: "没有记录订阅失败",
  });
  await delay(300);
  assert.equal(fake.subscribes.length, 1, "建立失败的订阅不应触发立刻重试");
  assert.equal(getBridgeState().subscribed, false);
  assert.equal(getBridgeState().phase, "ready", "helper 本身正常时仍应显示就绪");
});
