import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyHostProxyRouting,
  maintainHostProxy,
} from "./.build/client/host-proxy.js";

const SERVER_ID = "srv_classify";
const RELAY_ENDPOINT = "relay.example:443";

const RELAY_CONNECTION = {
  id: "conn-relay",
  type: "relay",
  relayEndpoint: RELAY_ENDPOINT,
  useTls: true,
  daemonPublicKeyB64: "PUBLIC_KEY",
  minimumSecurityMode: "protected",
};
const RELAY_ACTIVE = { type: "relay", endpoint: RELAY_ENDPOINT, display: "relay" };

function relayTarget(serverId) {
  return {
    type: "relay",
    serverId,
    relayEndpoint: RELAY_ENDPOINT,
    useTls: true,
    daemonPublicKeyB64: "PUBLIC_KEY",
    minimumSecurityMode: "protected",
  };
}

function classify(overrides = {}) {
  return classifyHostProxyRouting({
    serverId: SERVER_ID,
    connections: [RELAY_CONNECTION],
    activeConnection: RELAY_ACTIVE,
    activeConnectionId: RELAY_CONNECTION.id,
    connectionStatus: "online",
    ...overrides,
  });
}

test("按连接类型生成 target，可选字段照原值带上", () => {
  assert.deepEqual(classify(), { kind: "remote", target: relayTarget(SERVER_ID) });

  // 没有的可选字段不补默认值。
  assert.deepEqual(
    classify({
      connections: [
        { id: "conn-plain", type: "relay", relayEndpoint: "plain.example:443", daemonPublicKeyB64: "K" },
      ],
      activeConnection: { type: "relay", endpoint: "plain.example:443", display: "relay" },
      activeConnectionId: "conn-plain",
    }),
    {
      kind: "remote",
      target: {
        type: "relay",
        serverId: SERVER_ID,
        relayEndpoint: "plain.example:443",
        daemonPublicKeyB64: "K",
      },
    },
  );

  assert.deepEqual(
    classify({
      connections: [
        { id: "conn-tcp", type: "directTcp", endpoint: "192.168.1.20:6767", useTls: false },
      ],
      activeConnection: {
        type: "directTcp",
        endpoint: "192.168.1.20:6767",
        display: "192.168.1.20:6767",
      },
      activeConnectionId: "conn-tcp",
    }),
    {
      kind: "remote",
      target: { type: "directTcp", endpoint: "192.168.1.20:6767", useTls: false },
    },
  );

  assert.deepEqual(
    classify({
      connections: [
        { id: "conn-ssh", type: "remoteSsh", host: "build.example", sshPort: 2222, daemonPort: 6767 },
      ],
      activeConnection: { type: "remoteSsh", endpoint: "build.example", display: "ssh build.example" },
      activeConnectionId: "conn-ssh",
    }),
    {
      kind: "remote",
      target: { type: "remoteSsh", host: "build.example", sshPort: 2222, daemonPort: 6767 },
    },
  );
});

test("本机 host 判定为 local，不需要 host 代理", () => {
  for (const endpoint of [
    "127.0.0.1:6767",
    "localhost:6767",
    "app.localhost:6767",
    "[::1]:6767",
    "127.8.9.10:6767",
  ]) {
    assert.deepEqual(
      classify({
        connections: [{ id: "conn-tcp", type: "directTcp", endpoint }],
        activeConnection: { type: "directTcp", endpoint, display: endpoint },
        activeConnectionId: "conn-tcp",
      }),
      { kind: "local" },
      `endpoint ${endpoint} 应判定为本机`,
    );
  }

  for (const type of ["directSocket", "directPipe"]) {
    assert.deepEqual(
      classify({
        activeConnection: { type, endpoint: "/tmp/daemon.sock", display: "socket" },
        activeConnectionId: null,
      }),
      { kind: "local" },
      `${type} 应判定为本机`,
    );
  }

  // 还没有活跃连接时按保存的连接定义判断，不能因为状态不是 online 就漏掉本机 host。
  assert.deepEqual(
    classify({
      connections: [{ id: "conn-sock", type: "directSocket", path: "/tmp/daemon.sock" }],
      activeConnection: null,
      activeConnectionId: null,
      connectionStatus: "connecting",
    }),
    { kind: "local" },
  );
  assert.deepEqual(
    classify({ connections: [], activeConnection: null, activeConnectionId: null }),
    { kind: "local" },
    "没有任何连接定义时按本机处理",
  );
});

test("形似 loopback 的远程 endpoint 不当作本机", () => {
  for (const endpoint of [
    "128.0.0.1:6767",
    "10.0.0.5:6767",
    "localhost.example.com:6767",
    "127.0.0.1.example.com:6767",
  ]) {
    assert.deepEqual(
      classify({
        connections: [{ id: "conn-tcp", type: "directTcp", endpoint }],
        activeConnection: { type: "directTcp", endpoint, display: endpoint },
        activeConnectionId: "conn-tcp",
      }),
      { kind: "remote", target: { type: "directTcp", endpoint } },
      `endpoint ${endpoint} 应按远程 host 处理`,
    );
  }
});

test("多跳路由的 host 不支持 host 代理", () => {
  const routed = { kind: "unsupported", message: "多跳路由的 host 不支持 host 代理" };
  assert.deepEqual(
    classify({
      activeConnection: { type: "routed", endpoint: SERVER_ID, display: "routed" },
      activeConnectionId: null,
    }),
    routed,
  );
  assert.deepEqual(
    classify({
      connections: [{ id: "conn-routed", type: "routed", originServerId: SERVER_ID }],
      activeConnection: null,
      activeConnectionId: null,
      connectionStatus: "connecting",
    }),
    routed,
  );
});

test("host 未在线时等待", () => {
  for (const connectionStatus of ["connecting", "idle", "offline", "error"]) {
    const routing = classify({ connectionStatus });
    assert.equal(routing.kind, "waiting", `${connectionStatus} 时应等待`);
    assert.match(routing.message, /host/);
  }
});

test("按 activeConnectionId 或 endpoint 找到当前活跃连接", () => {
  const connections = [
    RELAY_CONNECTION,
    {
      id: "conn-relay-backup",
      type: "relay",
      relayEndpoint: "backup.example:443",
      daemonPublicKeyB64: "BACKUP_KEY",
    },
  ];
  const backupTarget = {
    type: "relay",
    serverId: SERVER_ID,
    relayEndpoint: "backup.example:443",
    daemonPublicKeyB64: "BACKUP_KEY",
  };

  assert.deepEqual(classify({ connections, activeConnectionId: "conn-relay-backup" }), {
    kind: "remote",
    target: backupTarget,
  });
  // id 已经对不上保存的连接时，退回按类型和 endpoint 匹配。
  assert.deepEqual(
    classify({
      connections,
      activeConnection: { type: "relay", endpoint: "backup.example:443", display: "relay" },
      activeConnectionId: "stale-id",
    }),
    { kind: "remote", target: backupTarget },
  );
});

test("找不到可用连接或连接字段不完整时等待", () => {
  // 活跃连接的 endpoint 和保存的连接都对不上。
  assert.equal(
    classify({
      activeConnection: { type: "relay", endpoint: "other.example:443", display: "relay" },
      activeConnectionId: "stale-id",
    }).kind,
    "waiting",
  );
  // 状态已经是 online，但还没有 activeConnection。
  assert.equal(classify({ activeConnection: null, activeConnectionId: null }).kind, "waiting");
  // relay 连接缺少 daemonPublicKeyB64，拼不出可用的 target。
  assert.equal(
    classify({
      connections: [{ id: "conn-relay", type: "relay", relayEndpoint: RELAY_ENDPOINT }],
    }).kind,
    "waiting",
  );
});

function relayHost(serverId) {
  return { serverId, label: "pve", connections: [{ ...RELAY_CONNECTION }] };
}

function onlineSnapshot(serverId, overrides = {}) {
  return {
    serverId,
    activeConnection: RELAY_ACTIVE,
    activeConnectionId: RELAY_CONNECTION.id,
    connectionStatus: "online",
    ...overrides,
  };
}

function proxySnapshot(serverId, overrides = {}) {
  return {
    serverId,
    partition: `persist:paseo-browser-host-${serverId}`,
    status: "ready",
    error: null,
    socksPort: 41234,
    ...overrides,
  };
}

/**
 * 安装假的 globalThis.__paseoHostRuntimeStore 和 globalThis.paseoDesktop，返回调用记录。
 * 默认是远程 relay host 在线、代理尚未启动、ensure 成功。
 * store / desktop / host / snapshot 传 null 表示显式置空；browser 覆盖桥的两个方法。
 */
function installHost(t, serverId, options = {}) {
  const calls = { status: 0, ensure: [] };
  const browser = options.browser ?? {};
  const host = options.host === undefined ? relayHost(serverId) : options.host;
  const snapshot =
    options.snapshot === undefined ? onlineSnapshot(serverId) : options.snapshot;
  globalThis.__paseoHostRuntimeStore =
    "store" in options
      ? options.store
      : {
          getHosts: () => (host === null ? [] : [host]),
          getSnapshot: (id) => (id === serverId ? snapshot : null),
        };
  globalThis.paseoDesktop =
    "desktop" in options
      ? options.desktop
      : {
          browser: {
            getHostProxyStatus: async (id) => {
              calls.status += 1;
              return await (browser.getHostProxyStatus?.(id) ?? null);
            },
            ensureHostProxy: async (input) => {
              calls.ensure.push(input);
              return await (browser.ensureHostProxy?.(input) ?? proxySnapshot(serverId));
            },
          },
        };
  t.after(() => {
    delete globalThis.__paseoHostRuntimeStore;
    delete globalThis.paseoDesktop;
  });
  return calls;
}

test("远程 host 在线且代理未启动时自动启动", async (t) => {
  const serverId = "srv_auto_start";
  const calls = installHost(t, serverId);

  assert.deepEqual(await maintainHostProxy(serverId), { state: "ready", socksPort: 41234 });
  assert.equal(calls.status, 1);
  assert.deepEqual(calls.ensure, [{ serverId, target: relayTarget(serverId) }]);
});

test("代理已在运行时只查询状态，不重复启动", async (t) => {
  const serverId = "srv_already_running";
  for (const status of ["ready", "reconnecting", "connecting"]) {
    const calls = installHost(t, serverId, {
      browser: {
        getHostProxyStatus: async () => proxySnapshot(serverId, { status }),
        ensureHostProxy: async () => {
          throw new Error(`${status} 时不应调用 ensureHostProxy`);
        },
      },
    });
    assert.deepEqual(
      await maintainHostProxy(serverId),
      { state: "ready", socksPort: 41234 },
      `${status} 且有端口时应直接复用`,
    );
    assert.equal(calls.ensure.length, 0);
  }
});

test("状态为 error 时重新 ensure，恢复后回到 ready", async (t) => {
  const serverId = "srv_error_retry";
  let relayReachable = false;
  // 模拟主进程里的代理 entry：端口已分配但 tunnel 连不上时状态是 error，ensure 成功才会变回 ready。
  let mainState = { status: "error", error: "relay 不可达" };
  const calls = installHost(t, serverId, {
    browser: {
      getHostProxyStatus: async () => proxySnapshot(serverId, mainState),
      ensureHostProxy: async () => {
        mainState = relayReachable ? {} : { status: "error", error: "relay 不可达" };
        return proxySnapshot(serverId, mainState);
      },
    },
  });

  assert.deepEqual(await maintainHostProxy(serverId), { state: "error", message: "relay 不可达" });
  relayReachable = true;
  assert.deepEqual(await maintainHostProxy(serverId), { state: "ready", socksPort: 41234 });
  assert.equal(calls.ensure.length, 2);

  // 恢复之后只查状态，不再 ensure。
  assert.deepEqual(await maintainHostProxy(serverId), { state: "ready", socksPort: 41234 });
  assert.equal(calls.ensure.length, 2);
  assert.equal(
    calls.ensure.some((input) => "forceReconnect" in input),
    false,
    "host 一直在线的重试不带 forceReconnect",
  );
});

test("host 恢复上线后的那一轮带 forceReconnect，之后不再重复 ensure", async (t) => {
  const serverId = "srv_recover";
  const snapshot = onlineSnapshot(serverId, {
    connectionStatus: "offline",
    activeConnection: null,
    activeConnectionId: null,
  });
  const calls = installHost(t, serverId, {
    snapshot,
    // 对应 daemon 重启、relay 断线后的典型状态：listener 和端口还在，tunnel 已经断开。
    browser: {
      getHostProxyStatus: async () => proxySnapshot(serverId, { status: "reconnecting" }),
    },
  });

  assert.equal((await maintainHostProxy(serverId)).state, "waiting");
  assert.equal(calls.status, 0, "host 离线时连状态都不用查");
  assert.equal(calls.ensure.length, 0, "host 离线时不应启动");

  Object.assign(snapshot, onlineSnapshot(serverId));
  assert.deepEqual(await maintainHostProxy(serverId), { state: "ready", socksPort: 41234 });
  assert.deepEqual(calls.ensure, [
    { serverId, target: relayTarget(serverId), forceReconnect: true },
  ]);

  assert.deepEqual(await maintainHostProxy(serverId), { state: "ready", socksPort: 41234 });
  assert.equal(calls.ensure.length, 1, "恢复之后不应每轮都 forceReconnect");
});

test("本机 host 不启动 host 代理", async (t) => {
  const serverId = "srv_local";
  const calls = installHost(t, serverId, {
    host: {
      serverId,
      label: "localhost",
      connections: [{ id: "conn-sock", type: "directSocket", path: "/tmp/daemon.sock" }],
    },
    snapshot: onlineSnapshot(serverId, {
      activeConnection: { type: "directSocket", endpoint: "/tmp/daemon.sock", display: "socket" },
      activeConnectionId: "conn-sock",
    }),
  });

  assert.deepEqual(await maintainHostProxy(serverId), { state: "not-needed" });
  assert.equal(calls.status, 0);
  assert.equal(calls.ensure.length, 0);
});

test("桌面端还没有这个 host 时等待", async (t) => {
  const serverId = "srv_missing_host";
  const calls = installHost(t, serverId, { host: null });

  const outcome = await maintainHostProxy(serverId);
  assert.equal(outcome.state, "waiting");
  assert.match(outcome.message, /还没有这个 host/);
  assert.equal(calls.ensure.length, 0);
});

test("桌面桥或 host runtime store 不可用、结构不符时返回 unsupported", async (t) => {
  const cases = [
    { name: "没有 preload 桥", options: () => ({ desktop: null }), expect: /不提供 host 代理接口/ },
    {
      name: "桥缺少 ensureHostProxy",
      options: () => ({ desktop: { browser: { getHostProxyStatus: async () => null } } }),
      expect: /不提供 host 代理接口/,
    },
    { name: "没有 host runtime store", options: () => ({ store: null }), expect: /host runtime store/ },
    {
      name: "store 缺少 getSnapshot",
      options: () => ({ store: { getHosts: () => [] } }),
      expect: /host runtime store/,
    },
    {
      name: "getHosts 返回的不是数组",
      options: () => ({ store: { getHosts: () => ({}), getSnapshot: () => null } }),
      expect: /结构和预期不一致/,
    },
    {
      name: "getHosts 抛错",
      options: () => ({
        store: {
          getHosts: () => {
            throw new Error("boom");
          },
          getSnapshot: () => null,
        },
      }),
      expect: /读取桌面端 host 状态失败：boom/,
    },
    {
      name: "connections 不是数组",
      options: (serverId) => ({ host: { serverId, label: "x", connections: {} } }),
      expect: /结构和预期不一致/,
    },
    {
      name: "connectionStatus 不是字符串",
      options: (serverId) => ({
        snapshot: onlineSnapshot(serverId, { connectionStatus: 42 }),
      }),
      expect: /结构和预期不一致/,
    },
    {
      name: "activeConnection 不是对象",
      options: (serverId) => ({
        snapshot: onlineSnapshot(serverId, { activeConnection: "relay" }),
      }),
      expect: /结构和预期不一致/,
    },
  ];

  for (const [index, item] of cases.entries()) {
    // 每个用例用独立的 serverId，避免上一轮的连接状态影响判定。
    const serverId = `srv_broken_${index}`;
    installHost(t, serverId, item.options(serverId));
    const outcome = await maintainHostProxy(serverId);
    assert.equal(outcome.state, "unsupported", item.name);
    assert.match(outcome.message, item.expect, item.name);
  }
});

test("ensure 返回异常或抛错时报告 error", async (t) => {
  const cases = [
    { name: "空结果", ensureHostProxy: async () => null, expect: /意外的结果/ },
    {
      name: "没有错误信息",
      ensureHostProxy: async () => ({ status: "connecting", socksPort: null, error: null }),
      expect: /状态为 connecting/,
    },
    {
      name: "IPC 抛错",
      ensureHostProxy: async () => {
        throw new Error("IPC 断开");
      },
      expect: /IPC 断开/,
    },
  ];

  for (const [index, item] of cases.entries()) {
    const serverId = `srv_bad_reply_${index}`;
    const calls = installHost(t, serverId, {
      browser: { getHostProxyStatus: async () => null, ensureHostProxy: item.ensureHostProxy },
    });
    const outcome = await maintainHostProxy(serverId);
    assert.equal(outcome.state, "error", item.name);
    assert.match(outcome.message, item.expect, item.name);
    assert.equal(calls.ensure.length, 1, item.name);
  }
});
