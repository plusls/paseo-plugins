import assert from "node:assert/strict";
import test from "node:test";
import { createSshAgentTargetTracker } from "./.build/server/target.js";

const TARGET_A = { kind: "unix", path: "/tmp/agent-a.sock" };
const TARGET_B = { kind: "unix", path: "/tmp/agent-b.sock" };
const TARGET_C = { kind: "unix", path: "/tmp/agent-c.sock" };

function active(clientId, target) {
  return { clientId, target };
}

function createHarness(initialOverrides = {}) {
  const handlers = new Map();
  let overrides = initialOverrides;
  const tracker = createSshAgentTargetTracker(
    {
      handle(definition, handler) {
        handlers.set(definition.name, handler);
      },
    },
    () => overrides,
  );
  const events = [];
  function subscribe(clientId, target) {
    const controller = new AbortController();
    handlers.get("ssh-agent-bridge.target")(
      { clientId, target },
      {
        push: (event) => {
          events.push(event);
          return Promise.resolve();
        },
        signal: controller.signal,
      },
    );
    return controller;
  }
  return {
    tracker,
    events,
    subscribe,
    setOverrides(next) {
      overrides = next;
    },
  };
}

test("按 clientId 返回已订阅 helper 的目标", { timeout: 15000 }, () => {
  const { tracker, subscribe, events } = createHarness();
  const first = subscribe("c1", TARGET_A);
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_A));
  assert.equal(tracker.targetFor("c2"), null);
  assert.equal(events.length, 1);

  first.abort();
  assert.equal(tracker.targetFor("c1"), null);
  tracker.close();
});

test("同一 client 重新订阅后，旧订阅的 abort 不影响新目标", { timeout: 15000 }, () => {
  const { tracker, subscribe } = createHarness();
  const oldSubscription = subscribe("c1", TARGET_A);
  const newSubscription = subscribe("c1", TARGET_C);
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_C));

  oldSubscription.abort();
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_C));

  newSubscription.abort();
  assert.equal(tracker.targetFor("c1"), null);
  tracker.close();
});

test("同一 client 的多个窗口同时订阅时，当前订阅的窗口断开后由仍在线的窗口接替", { timeout: 15000 }, () => {
  // Paseo 每个窗口各加载一份插件 client，它们用同一个 helperId 订阅。
  const { tracker, subscribe } = createHarness();
  const firstWindow = subscribe("c1", TARGET_A);
  const secondWindow = subscribe("c1", TARGET_C);
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_C));

  secondWindow.abort();
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_A));

  firstWindow.abort();
  assert.equal(tracker.targetFor("c1"), null);
  tracker.close();
});

test("override 替换自动目标，null 表示自动，更新立即生效", { timeout: 15000 }, () => {
  const { tracker, subscribe, setOverrides } = createHarness({ c1: TARGET_B });
  subscribe("c1", TARGET_A);
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_B));

  setOverrides({ c1: null });
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_A));

  // helper 没有上报目标，覆盖也是自动时没有有效目标，适配器回退本机。
  subscribe("c1", null);
  assert.equal(tracker.targetFor("c1"), null);

  setOverrides({ c1: TARGET_C });
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_C));
  tracker.close();
});

test("override 只影响对应的 clientId，未知 client 没有目标", { timeout: 15000 }, () => {
  const { tracker, subscribe } = createHarness({ c1: TARGET_B });
  assert.equal(tracker.targetFor("c1"), null, "没有订阅时不能只靠 override 使用目标");

  subscribe("c1", TARGET_A);
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_B));

  subscribe("c2", TARGET_C);
  assert.deepEqual(tracker.targetFor("c2"), active("c2", TARGET_C));
  assert.deepEqual(tracker.targetFor("c1"), active("c1", TARGET_B));
  tracker.close();
});

test("close 清空订阅", { timeout: 15000 }, () => {
  const { tracker, subscribe } = createHarness();
  subscribe("c1", TARGET_A);
  tracker.close();
  assert.equal(tracker.targetFor("c1"), null);
});
