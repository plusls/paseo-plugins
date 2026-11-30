import assert from "node:assert/strict";
import test from "node:test";
import { startSshAgentTarget } from "./.build/client/controller.js";
import { delay, waitFor } from "./harness.mjs";

const TARGET_A = { kind: "unix", path: "/tmp/agent-a.sock" };
const TARGET_B = { kind: "unix", path: "/tmp/agent-b.sock" };

function createFakeClient() {
  const subscribes = [];
  const context = {
    subscribe(_contract, input, _onEvent, options) {
      const record = { input, options, released: false };
      let resolveReady;
      record.handle = {
        ready: new Promise((resolve) => {
          resolveReady = resolve;
        }),
        release: async () => {
          record.released = true;
        },
      };
      subscribes.push(record);
      Promise.resolve().then(() => resolveReady());
      return record.handle;
    },
  };
  return { context, subscribes };
}

/** daemon 一直拒绝订阅：按 Paseo 的实际顺序，先让 handle.ready reject，再同步回调 onClosed。 */
function createRejectingClient() {
  const subscribes = [];
  const context = {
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
    present: true,
    helperId: "helper-a",
    target: TARGET_A,
    pollMs: 20,
    ...overrides,
  };
  return {
    env: {
      desktopAvailable: () => settings.desktop,
      readTarget: async () =>
        settings.present
          ? { helperId: settings.helperId, target: settings.target }
          : null,
      pollMs: settings.pollMs,
    },
    settings,
  };
}

test("有目标时订阅，停止时释放", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env } = createEnv();
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1, { message: "没有建立订阅" });
  const record = fake.subscribes[0];
  assert.equal(record.input.clientId, "helper-a");
  assert.deepEqual(record.input.target, TARGET_A);
  assert.equal(fake.subscribes.length, 1);

  stop();
  assert.equal(record.released, true);
});

test("helper 存在但目标为 null 时仍然订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env } = createEnv({ target: null });
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1, { message: "没有建立订阅" });
  assert.equal(fake.subscribes[0].input.clientId, "helper-a");
  assert.equal(fake.subscribes[0].input.target, null);
});

test("读不到 helper ready 时不订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env } = createEnv({ present: false });
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await delay(100);
  assert.equal(fake.subscribes.length, 0);
});

test("桌面桥不可用时不订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv({ desktop: false });
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await delay(100);
  assert.equal(fake.subscribes.length, 0);

  settings.desktop = true;
  await waitFor(() => fake.subscribes.length === 1, { message: "桌面桥恢复后没有订阅" });
});

test("目标变化时释放旧订阅并建立新订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv();
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1, { message: "没有建立第一个订阅" });
  const first = fake.subscribes[0];
  settings.target = TARGET_B;

  await waitFor(() => fake.subscribes.length === 2, { message: "目标变化后没有重新订阅" });
  const second = fake.subscribes[1];
  assert.deepEqual(second.input.target, TARGET_B);
  assert.equal(first.released, true);
});

test("helperId 变化但目标相同时重新订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv();
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1, { message: "没有建立第一个订阅" });
  const first = fake.subscribes[0];
  settings.helperId = "helper-b";

  await waitFor(() => fake.subscribes.length === 2, { message: "helperId 变化后没有重新订阅" });
  assert.equal(fake.subscribes[1].input.clientId, "helper-b");
  assert.equal(first.released, true);
});

test("目标变成 null 时重新订阅空目标", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv();
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1, { message: "没有建立订阅" });
  const first = fake.subscribes[0];
  settings.target = null;

  await waitFor(() => fake.subscribes.length === 2, { message: "目标变成 null 后没有重新订阅" });
  assert.equal(fake.subscribes[1].input.target, null);
  assert.equal(first.released, true);
});

test("helper 消失后释放订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv();
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1, { message: "没有建立订阅" });
  const record = fake.subscribes[0];
  settings.present = false;

  await waitFor(() => record.released, { message: "helper 消失后没有释放订阅" });
});

test("旧订阅的关闭回调不清掉新订阅", { timeout: 15000 }, async (t) => {
  const fake = createFakeClient();
  const { env, settings } = createEnv();
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1, { message: "没有建立订阅" });
  const first = fake.subscribes[0];
  settings.target = TARGET_B;
  await waitFor(() => fake.subscribes.length === 2, { message: "没有建立新订阅" });
  const second = fake.subscribes[1];

  first.options.onClosed({ error: new Error("旧订阅关闭") });
  await delay(100);
  assert.equal(second.released, false);
});

test("订阅被拒绝时等下一轮轮询再试，不会立刻重连", { timeout: 15000 }, async (t) => {
  const fake = createRejectingClient();
  const { env } = createEnv({ pollMs: 200 });
  const stop = startSshAgentTarget(fake.context, env);
  t.after(stop);

  await waitFor(() => fake.subscribes.length === 1, { message: "没有尝试订阅" });
  await delay(80);
  assert.equal(fake.subscribes.length, 1, "建立失败的订阅不应触发立刻重试");
  // 下一轮轮询仍会重试，直到订阅成功。
  await waitFor(() => fake.subscribes.length === 2, { message: "下一轮轮询没有重试订阅" });
});
