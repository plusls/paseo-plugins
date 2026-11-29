import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { createSshAgentBridge } from "./.build/server/adapter.js";
import {
  makeHome,
  readExact,
  removeDir,
  startBridge,
  startFakeLinkService,
  startUnixAgent,
} from "./harness.mjs";

const AGENT_FAILURE = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x05]);
const TARGET = { kind: "unix", path: "/tmp/client-agent.sock" };

async function makeTemp(t) {
  const home = await makeHome();
  t.after(() => removeDir(home));
  return home;
}

async function sendAndReceive(socketPath, payload) {
  const client = net.connect(socketPath);
  await once(client, "connect");
  client.write(payload);
  const [data] = await once(client, "data");
  client.destroy();
  return data;
}

test("目标存在时通过 client-bridge link service 转发字节", { timeout: 20000 }, async (t) => {
  const home = await makeTemp(t);
  const link = await startFakeLinkService(home);
  t.after(() => link.close());
  const { bridge, socketPath } = startBridge(t, home, {
    fallbackSocketPath: null,
    linkSocketPath: link.socketPath,
    resolveTarget: async () => ({ clientId: "helper-a", target: TARGET }),
  });
  await bridge.ready;

  const client = net.connect(socketPath);
  await once(client, "connect");
  t.after(() => client.destroy());
  client.write("hello");
  const reply = await readExact(client, "link:hello".length);
  assert.equal(reply.toString("utf8"), "link:hello");
  assert.deepEqual(link.requests, [
    { target: TARGET, requestedBy: "ssh-agent", clientId: "helper-a" },
  ]);
});

test("没有活跃目标时回退到本机 SSH_AUTH_SOCK", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖 unix socket");
    return;
  }
  const home = await makeTemp(t);
  const localPath = path.join(home, "local-agent.sock");
  const local = await startUnixAgent(localPath, "local:");
  t.after(() => local.close());
  const { bridge, socketPath } = startBridge(t, home, {
    fallbackSocketPath: localPath,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => null,
  });
  await bridge.ready;

  const reply = await sendAndReceive(socketPath, Buffer.from("ping"));
  assert.deepEqual(reply, Buffer.from("local:ping"));
});

test("link service 不可达时回退到本机 SSH_AUTH_SOCK", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖 unix socket");
    return;
  }
  const home = await makeTemp(t);
  const localPath = path.join(home, "local-agent.sock");
  const local = await startUnixAgent(localPath, "fallback:");
  t.after(() => local.close());
  const { bridge, socketPath } = startBridge(t, home, {
    fallbackSocketPath: localPath,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => ({ clientId: "helper-a", target: TARGET }),
  });
  await bridge.ready;

  const reply = await sendAndReceive(socketPath, Buffer.from("ping"));
  assert.deepEqual(reply, Buffer.from("fallback:ping"));
});

test("查询活跃 client 失败时回退到本机 SSH_AUTH_SOCK", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖 unix socket");
    return;
  }
  const home = await makeTemp(t);
  const localPath = path.join(home, "local-agent.sock");
  const local = await startUnixAgent(localPath, "fallback:");
  t.after(() => local.close());
  const { bridge, socketPath } = startBridge(t, home, {
    fallbackSocketPath: localPath,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => {
      throw new Error("link service 不可达");
    },
  });
  await bridge.ready;

  const reply = await sendAndReceive(socketPath, Buffer.from("ping"));
  assert.deepEqual(reply, Buffer.from("fallback:ping"));
});

test("link service 返回错误时回退到本机 SSH_AUTH_SOCK", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖 unix socket");
    return;
  }
  const home = await makeTemp(t);
  const localPath = path.join(home, "local-agent.sock");
  const local = await startUnixAgent(localPath, "fallback:");
  t.after(() => local.close());
  const link = await startFakeLinkService(home, { mode: "error", message: "目标拒绝连接" });
  t.after(() => link.close());
  const { bridge, socketPath } = startBridge(t, home, {
    fallbackSocketPath: localPath,
    linkSocketPath: link.socketPath,
    resolveTarget: async () => ({ clientId: "helper-a", target: TARGET }),
  });
  await bridge.ready;

  const reply = await sendAndReceive(socketPath, Buffer.from("ping"));
  assert.deepEqual(reply, Buffer.from("fallback:ping"));
});

test("没有活跃目标也没有 fallback 时返回 SSH_AGENT_FAILURE", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖 unix socket");
    return;
  }
  const home = await makeTemp(t);
  const { bridge, socketPath } = startBridge(t, home, {
    fallbackSocketPath: null,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => null,
  });
  await bridge.ready;

  const client = net.connect(socketPath);
  await once(client, "connect");
  const chunks = [];
  client.on("data", (chunk) => chunks.push(chunk));
  await once(client, "end");
  assert.deepEqual(Buffer.concat(chunks), AGENT_FAILURE);
});

test("fallback 指向 bridge 自己时不会递归回退", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖 unix socket");
    return;
  }
  const home = await makeTemp(t);
  const socketPath = path.join(home, "self.sock");
  const bridge = createSshAgentBridge({
    socketPath,
    fallbackSocketPath: socketPath,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => null,
  });
  t.after(() => bridge.close());
  await bridge.ready;

  const client = net.connect(socketPath);
  await once(client, "connect");
  const chunks = [];
  client.on("data", (chunk) => chunks.push(chunk));
  await once(client, "end");
  assert.deepEqual(Buffer.concat(chunks), AGENT_FAILURE);
});

test("socket 目录是符号链接时拒绝启动且不改目标权限", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖符号链接");
    return;
  }
  const home = await makeTemp(t);
  const targetDir = path.join(home, "target");
  mkdirSync(targetDir, { mode: 0o755 });
  chmodSync(targetDir, 0o755);
  symlinkSync(targetDir, path.join(home, "ssh-agent-bridge"), "dir");

  const socketPath = path.join(home, "ssh-agent-bridge", "ssh-agent.sock");
  const bridge = createSshAgentBridge({
    socketPath,
    fallbackSocketPath: null,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => null,
  });
  t.after(() => bridge.close());

  await assert.rejects(bridge.ready, /socket 目录不安全/);
  assert.equal(bridge.availablePath(), null);
  assert.equal(statSync(targetDir).mode & 0o777, 0o755);
});

test("启动失败后 close 不删除链接目标里的同名文件", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖符号链接");
    return;
  }
  const home = await makeTemp(t);
  const targetDir = path.join(home, "target");
  mkdirSync(targetDir, { mode: 0o700 });
  const sentinel = path.join(targetDir, "ssh-agent.sock");
  writeFileSync(sentinel, "keep");
  symlinkSync(targetDir, path.join(home, "ssh-agent-bridge"), "dir");

  const socketPath = path.join(home, "ssh-agent-bridge", "ssh-agent.sock");
  const bridge = createSshAgentBridge({
    socketPath,
    fallbackSocketPath: null,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => null,
  });
  t.after(() => bridge.close());

  await assert.rejects(bridge.ready, /socket 目录不安全/);
  bridge.close();
  assert.equal(existsSync(sentinel), true, "close 不能删除链接目标里的同名文件");
  assert.equal(readFileSync(sentinel, "utf8"), "keep");
});

test("关闭时删除自己的 socket", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows 使用命名管道");
    return;
  }
  const home = await makeTemp(t);
  const { bridge, socketPath } = startBridge(t, home, {
    fallbackSocketPath: null,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => null,
  });
  await bridge.ready;
  assert.equal(existsSync(socketPath), true);
  bridge.close();
  assert.equal(existsSync(socketPath), false);
  assert.equal(bridge.availablePath(), null);
});
