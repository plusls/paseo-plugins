import assert from "node:assert/strict";
import test from "node:test";
import { injectSshAgentEnv } from "./.build/server/hook-env.js";

const SOCKET_PATH = "/tmp/ssh-agent-bridge.sock";

function fakeAgent({ ready = Promise.resolve(), path = SOCKET_PATH } = {}) {
  return {
    ready,
    availablePath: () => path,
  };
}

test("没有 SSH_AUTH_SOCK 时注入可用路径", { timeout: 15000 }, async () => {
  const request = { workspaceId: "workspace-1", env: { HOME: "/home/user" } };
  const result = await injectSshAgentEnv(request, fakeAgent());
  assert.deepEqual(result, {
    workspaceId: "workspace-1",
    env: { HOME: "/home/user", SSH_AUTH_SOCK: SOCKET_PATH },
  });
  assert.equal(request.env.SSH_AUTH_SOCK, undefined);
});

test("已有 SSH_AUTH_SOCK 时不覆盖", { timeout: 15000 }, async () => {
  const request = { env: { SSH_AUTH_SOCK: "/tmp/original.sock" } };
  assert.equal(await injectSshAgentEnv(request, fakeAgent()), undefined);
});

test("SSH_AUTH_SOCK 被显式置空时同样不注入", { timeout: 15000 }, async () => {
  const request = { env: { SSH_AUTH_SOCK: "" } };
  assert.equal(await injectSshAgentEnv(request, fakeAgent()), undefined);
});

test("listener 启动失败时不注入", { timeout: 15000 }, async () => {
  const request = { env: {} };
  assert.equal(
    await injectSshAgentEnv(request, fakeAgent({ ready: Promise.reject(new Error("bind 失败")) })),
    undefined,
  );
});
