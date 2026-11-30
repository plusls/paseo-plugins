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
  expiresIn,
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

test("fallback 经符号链接或另一种路径拼写指向 bridge 自己时同样不会递归回退", { timeout: 10000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("这个用例依赖 unix socket 的路径别名");
    return;
  }
  const home = await makeTemp(t);
  const realDir = path.join(home, "real");
  mkdirSync(realDir);
  chmodSync(realDir, 0o700);
  symlinkSync(realDir, path.join(home, "alias"), "dir");
  const socketPath = path.join(realDir, "agent.sock");
  // 字符串比较认不出这两种写法，只有比较 inode 才知道它们连回的是 bridge 自己的 listener。
  const variants = [
    ["符号链接目录", path.join(home, "alias", "agent.sock")],
    ["带 .. 的路径", `${realDir}${path.sep}..${path.sep}real${path.sep}agent.sock`],
  ];
  for (const [name, fallbackSocketPath] of variants) {
    let resolveCalls = 0;
    const bridge = createSshAgentBridge({
      socketPath,
      fallbackSocketPath,
      linkSocketPath: path.join(home, "missing-link.sock"),
      resolveTarget: async () => {
        resolveCalls += 1;
        return null;
      },
    });
    t.after(() => bridge.close());
    await bridge.ready;

    // 回退连回自己时请求会在 listener 之间无限转圈、收不到应答；限时等待，让断言直接失败，不拖到用例超时。
    const reply = await Promise.race([
      sendAndReceive(socketPath, Buffer.from("ping")),
      expiresIn(2_000).then(() => null),
    ]);
    assert.deepEqual(reply, AGENT_FAILURE, name);
    assert.equal(resolveCalls, 1, `${name}：回退不能再连回 bridge 自己`);
    bridge.close();
  }
});

test("同一路径上已有实例在监听时，后启动的实例启动失败且不删除前一个实例的 socket", { timeout: 20000 }, async (t) => {
  const home = await makeTemp(t);
  const first = startBridge(t, home, {
    fallbackSocketPath: null,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => null,
  });
  await first.bridge.ready;

  // 同一目录用另一个插件 ID 装了第二份时，两个实例的 socket 路径相同。
  const second = createSshAgentBridge({
    socketPath: first.socketPath,
    fallbackSocketPath: null,
    linkSocketPath: path.join(home, "missing-link.sock"),
    resolveTarget: async () => null,
  });
  t.after(() => second.close());

  await assert.rejects(second.ready, /已经有另一个 ssh-agent listener 在监听/);
  assert.equal(second.availablePath(), null, "启动失败的实例不给 hook 注入路径");
  second.close();
  // 前一个实例的 socket 还在，也还能应答。
  const reply = await sendAndReceive(first.socketPath, Buffer.from("ping"));
  assert.deepEqual(reply, AGENT_FAILURE);
});

test("失败应答发完后关闭连接，不等调用方先关", { timeout: 15000 }, async (t) => {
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

  // 连接保持半开：收到应答后调用方不会自动关闭自己这一侧。
  const client = net.connect({ path: socketPath, allowHalfOpen: true });
  await once(client, "connect");
  t.after(() => client.destroy());
  client.on("error", () => {});
  client.write("ping");
  assert.deepEqual(await readExact(client, AGENT_FAILURE.length), AGENT_FAILURE);

  // 服务端如果只是半关闭，调用方后续写入会被一个已经答完的连接悄悄收下；彻底关闭后写入会以 EPIPE 或 RST 收场。
  const closed = new Promise((resolve) => client.once("close", () => resolve(true)));
  client.write("late");
  assert.equal(await Promise.race([closed, expiresIn(2_000)]), true, "失败应答发完后服务端没有关闭连接");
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
