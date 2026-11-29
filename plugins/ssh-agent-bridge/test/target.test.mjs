import assert from "node:assert/strict";
import test from "node:test";
import { createSshAgentTargetTracker } from "./.build/server/target.js";

const TARGET_A = { kind: "unix", path: "/tmp/agent-a.sock" };
const TARGET_B = { kind: "unix", path: "/tmp/agent-b.sock" };
const TARGET_C = { kind: "unix", path: "/tmp/agent-c.sock" };

function active(clientId, target) {
  return { clientId, target };
}

function createHarness() {
  const handlers = new Map();
  const tracker = createSshAgentTargetTracker({
    handle(definition, handler) {
      handlers.set(definition.name, handler);
    },
  });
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
  return { tracker, events, subscribe };
}

test("最新订阅的 client 决定活跃目标，断开后回退", { timeout: 15000 }, () => {
  const { tracker, subscribe, events } = createHarness();
  const first = subscribe("c1", TARGET_A);
  assert.deepEqual(tracker.activeTarget(), active("c1", TARGET_A));

  const second = subscribe("c2", TARGET_B);
  assert.deepEqual(tracker.activeTarget(), active("c2", TARGET_B));
  assert.equal(events.length, 2);

  second.abort();
  assert.deepEqual(tracker.activeTarget(), active("c1", TARGET_A));

  first.abort();
  assert.equal(tracker.activeTarget(), null);
  tracker.close();
});

test("同一 client 重新订阅后，旧订阅的 abort 不影响新目标", { timeout: 15000 }, () => {
  const { tracker, subscribe } = createHarness();
  const oldSubscription = subscribe("c1", TARGET_A);
  const newSubscription = subscribe("c1", TARGET_C);
  assert.deepEqual(tracker.activeTarget(), active("c1", TARGET_C));

  oldSubscription.abort();
  assert.deepEqual(tracker.activeTarget(), active("c1", TARGET_C));

  newSubscription.abort();
  assert.equal(tracker.activeTarget(), null);
  tracker.close();
});

test("close 清空订阅", { timeout: 15000 }, () => {
  const { tracker, subscribe } = createHarness();
  subscribe("c1", TARGET_A);
  tracker.close();
  assert.equal(tracker.activeTarget(), null);
});
