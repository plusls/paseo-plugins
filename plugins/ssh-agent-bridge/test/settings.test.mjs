import assert from "node:assert/strict";
import test from "node:test";
import { sshAgentTargetSettings } from "./.build/shared/settings.js";
import { parseSshAgentPath } from "./.build/shared/target.js";

const schema = sshAgentTargetSettings.schema;

test("解析空对象得到空 overrides", { timeout: 15000 }, () => {
  assert.deepEqual(schema.parse({}), { overrides: {} });
});

test("保留 null 自动值和各类目标", { timeout: 15000 }, () => {
  const values = schema.parse({
    overrides: {
      "helper-a": null,
      "helper-b": { kind: "unix", path: "/tmp/agent.sock" },
      "helper-c": { kind: "pipe", path: "\\\\.\\pipe\\openssh-ssh-agent" },
      "helper-d": { kind: "tcp", host: "127.0.0.1", port: 1234 },
    },
  });
  assert.deepEqual(values.overrides, {
    "helper-a": null,
    "helper-b": { kind: "unix", path: "/tmp/agent.sock" },
    "helper-c": { kind: "pipe", path: "\\\\.\\pipe\\openssh-ssh-agent" },
    "helper-d": { kind: "tcp", host: "127.0.0.1", port: 1234 },
  });
});

test("拒绝空路径的覆盖目标", { timeout: 15000 }, () => {
  assert.equal(
    schema.safeParse({ overrides: { "helper-a": { kind: "unix", path: "" } } }).success,
    false,
  );
});

test("设置页路径按平台解析为 pipe 或 unix", { timeout: 15000 }, () => {
  const pipePath = "\\\\.\\pipe\\openssh-ssh-agent";
  assert.deepEqual(parseSshAgentPath(pipePath, "win32"), { kind: "pipe", path: pipePath });
  assert.deepEqual(parseSshAgentPath("C:\\agent.sock", "win32"), {
    kind: "unix",
    path: "C:\\agent.sock",
  });
  for (const platform of ["darwin", "linux", null]) {
    assert.deepEqual(parseSshAgentPath(pipePath, platform), { kind: "unix", path: pipePath });
  }
});
