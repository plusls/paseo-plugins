import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyHostProxyRouting,
  maintainHostProxy,
  readHostProxyBridge,
  readHostRuntimeStore,
  releaseHostProxyIfHostGone,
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
  return `relay://${RELAY_ENDPOINT}/${serverId}?key=PUBLIC_KEY&ssl=true&security=protected`;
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

test("按连接类型序列化 target，可选项按 Paseo 的规则处理", () => {
  assert.deepEqual(classify(), { kind: "remote", target: relayTarget(SERVER_ID) });

  // 没有写 useTls 时，443 端口的 relay 默认启用 TLS；其余可选参数不补。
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
      target: `relay://plain.example:443/${SERVER_ID}?key=K&ssl=true`,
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
      target: "tcp://192.168.1.20:6767",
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
      // daemonPort 等于默认的 6767 时不写进 URI。
      target: "ssh://build.example:2222",
    },
  );
});

test("target 的 URI 编码与 Paseo 的序列化保持一致", () => {
  const targetFor = (connection) =>
    classify({
      connections: [connection],
      activeConnection: { type: connection.type, endpoint: "", display: "" },
      activeConnectionId: connection.id,
    }).target;

  assert.equal(
    targetFor({ id: "tcp", type: "directTcp", endpoint: "[2001:db8::1]:6767", useTls: true }),
    "tcp://[2001:db8::1]:6767?ssl=true",
  );
  assert.equal(
    targetFor({
      id: "ssh",
      type: "remoteSsh",
      host: "deploy@build.example",
      sshPort: 2222,
      daemonPort: 7000,
    }),
    "ssh://deploy@build.example:2222?daemonPort=7000",
  );
  // sshPort 没配置时不写端口，交给 ssh 用默认端口。
  assert.equal(
    targetFor({ id: "ssh-default", type: "remoteSsh", host: "build.example" }),
    "ssh://build.example",
  );
  // 非 443 的 relay 在没有 useTls 时不加 ssl。
  assert.equal(
    targetFor({
      id: "relay-plain",
      type: "relay",
      relayEndpoint: "relay.example:9000",
      daemonPublicKeyB64: "K",
    }),
    `relay://relay.example:9000/${SERVER_ID}?key=K`,
  );
  // Base64 公钥里的 +、/、= 必须转义，否则桌面端解析查询参数时 + 会变成空格。
  assert.equal(
    targetFor({
      id: "relay-key",
      type: "relay",
      relayEndpoint: "relay.example:9000",
      daemonPublicKeyB64: "a+/b=",
    }),
    `relay://relay.example:9000/${SERVER_ID}?key=a%2B%2Fb%3D`,
  );
  // directTcp 的 endpoint 必须是 host:port，缺端口时拼不出 target，按等待处理。
  assert.equal(
    classify({
      connections: [{ id: "tcp-bad", type: "directTcp", endpoint: "example.com" }],
      activeConnection: { type: "directTcp", endpoint: "example.com", display: "" },
      activeConnectionId: "tcp-bad",
    }).kind,
    "waiting",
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
      { kind: "remote", target: `tcp://${endpoint}` },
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
  const backupTarget = `relay://backup.example:443/${SERVER_ID}?key=BACKUP_KEY&ssl=true`;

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

test("校验桌面端对象的形状：缺任何一个 host 代理方法都当作不可用", () => {
  const method = async () => null;
  const full = {
    browser: { getHostProxyStatus: method, ensureHostProxy: method, releaseHostProxy: method },
  };
  assert.ok(readHostProxyBridge(full));

  const cases = [
    ["paseoDesktop 不是对象", undefined],
    ["没有 browser", {}],
    ["缺少 ensureHostProxy", { browser: { getHostProxyStatus: method, releaseHostProxy: method } }],
    ["缺少 releaseHostProxy", { browser: { getHostProxyStatus: method, ensureHostProxy: method } }],
    ["方法不是函数", { browser: { ...full.browser, getHostProxyStatus: true } }],
  ];
  for (const [name, desktop] of cases) {
    assert.equal(readHostProxyBridge(desktop), null, name);
  }

  const store = { getHosts: () => [], getSnapshot: () => null };
  assert.equal(readHostRuntimeStore(store), store);
  assert.equal(readHostRuntimeStore(undefined), null);
  assert.equal(readHostRuntimeStore({ getHosts: () => [] }), null, "缺少 getSnapshot");
});

// ---------- maintainHostProxy ----------

// 同一个 host 保存的第二条 relay 连接，用来模拟用户在 Paseo 里切换活跃连接。
const BACKUP_CONNECTION = {
  id: "conn-relay-backup",
  type: "relay",
  relayEndpoint: "backup.example:443",
  daemonPublicKeyB64: "BACKUP_KEY",
};
const BACKUP_ACTIVE = { type: "relay", endpoint: BACKUP_CONNECTION.relayEndpoint, display: "relay" };

function backupTarget(serverId) {
  return `relay://${BACKUP_CONNECTION.relayEndpoint}/${serverId}?key=${BACKUP_CONNECTION.daemonPublicKeyB64}&ssl=true`;
}

function relayHost(serverId) {
  return { serverId, label: "pve", connections: [{ ...RELAY_CONNECTION }] };
}

function twoRelayHost(serverId) {
  return {
    serverId,
    label: "pve",
    connections: [{ ...RELAY_CONNECTION }, { ...BACKUP_CONNECTION }],
  };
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

function offlineSnapshotFields() {
  return { connectionStatus: "offline", activeConnection: null, activeConnectionId: null };
}

/** 把 snapshot 原地切到备用连接；online 为 false 时停在 connecting，对应 Paseo 切换过程中短暂的状态。 */
function switchToBackup(snapshot, { online = true } = {}) {
  snapshot.activeConnection = BACKUP_ACTIVE;
  snapshot.activeConnectionId = BACKUP_CONNECTION.id;
  snapshot.connectionStatus = online ? "online" : "connecting";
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
 * 搭一套假的桌面端，返回 host 代理函数用的 runtime 和调用记录。默认是远程 relay host 在线、代理尚未启动、ensure 成功。
 * - host 传 null 表示这个 serverId 不在 host 列表里。
 * - snapshot 是 getSnapshot 返回的对象，测试原地修改它来模拟连接状态变化。
 * - store / bridge 传值则整个替换（null 表示桌面端没有这个对象）；browser 覆盖桥的三个方法，未覆盖的保持默认。
 */
function createDesktop(serverId, options = {}) {
  const calls = { status: 0, ensure: [], release: [] };
  const browser = options.browser ?? {};
  const snapshot = options.snapshot === undefined ? onlineSnapshot(serverId) : options.snapshot;
  const hosts = options.host === null ? [] : [options.host ?? relayHost(serverId)];
  const store =
    "store" in options
      ? options.store
      : {
          getHosts: () => hosts,
          getSnapshot: (id) => (id === serverId ? snapshot : null),
        };
  const bridge =
    "bridge" in options
      ? options.bridge
      : {
          getHostProxyStatus: async (id) => {
            calls.status += 1;
            return browser.getHostProxyStatus ? await browser.getHostProxyStatus(id) : null;
          },
          ensureHostProxy: async (input) => {
            calls.ensure.push(input);
            return browser.ensureHostProxy
              ? await browser.ensureHostProxy(input)
              : proxySnapshot(serverId);
          },
          releaseHostProxy: async (id) => {
            calls.release.push(id);
            if (browser.releaseHostProxy) await browser.releaseHostProxy(id);
          },
        };
  return { calls, snapshot, runtime: { readBridge: () => bridge, readStore: () => store } };
}

/** 代理“一定不应被 ensure”的 browser：被调用时抛错，断言失败时能看到是哪一轮。 */
function ensureMustNotRun(status) {
  return async () => {
    throw new Error(`${status} 时不应调用 ensureHostProxy`);
  };
}

test("远程 host 在线且代理未启动时自动启动", async () => {
  const serverId = "srv_auto_start";
  const desktop = createDesktop(serverId);

  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.equal(desktop.calls.status, 1);
  assert.deepEqual(desktop.calls.ensure, [{ serverId, target: relayTarget(serverId) }]);
});

test("代理已在运行时本实例只在第一轮 ensure 一次，之后只查询状态", async () => {
  // 条目可能是上一个插件实例（reload、停用后重新启用）留下的，里面的 target 不一定还是现在选中的连接；
  // 所以每个实例第一次见到这个 host 时都要把自己的 target 交给主进程一次，之后的轮次不再重复。
  for (const status of ["ready", "reconnecting", "connecting"]) {
    const serverId = `srv_already_running_${status}`;
    // ensure 返回时主进程已经把条目的 target 换成新的，状态是 ready。
    const desktop = createDesktop(serverId, {
      browser: {
        getHostProxyStatus: async () => proxySnapshot(serverId, { status }),
        ensureHostProxy: async () => proxySnapshot(serverId),
      },
    });
    assert.deepEqual(
      await maintainHostProxy(serverId, { runtime: desktop.runtime }),
      { state: "ready", socksPort: 41234 },
      `${status} 且有端口时应直接复用`,
    );
    assert.deepEqual(
      desktop.calls.ensure,
      [{ serverId, target: relayTarget(serverId) }],
      `${status} 时第一轮只同步 target，不强制重连`,
    );

    assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
      state: "ready",
      socksPort: 41234,
    });
    assert.equal(desktop.calls.ensure.length, 1, `${status} 且 target 没变时不应重复 ensure`);
  }
});

test("状态为 error 时重新 ensure，恢复后回到 ready", async () => {
  const serverId = "srv_error_retry";
  let relayReachable = false;
  // 模拟主进程里的代理条目：端口已分配但 tunnel 连不上时状态是 error，ensure 成功才会变回 ready。
  let mainState = { status: "error", error: "relay 不可达" };
  const desktop = createDesktop(serverId, {
    browser: {
      getHostProxyStatus: async () => proxySnapshot(serverId, mainState),
      ensureHostProxy: async () => {
        mainState = relayReachable ? {} : { status: "error", error: "relay 不可达" };
        return proxySnapshot(serverId, mainState);
      },
    },
  });

  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "error",
    message: "relay 不可达",
  });
  relayReachable = true;
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.equal(desktop.calls.ensure.length, 2);

  // 恢复之后只查状态，不再 ensure。
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.equal(desktop.calls.ensure.length, 2);
  assert.equal(
    desktop.calls.ensure.some((input) => "forceReconnect" in input),
    false,
    "host 一直在线的重试不带 forceReconnect",
  );
});

test("host 恢复上线、tunnel 已断开时那一轮带 forceReconnect 重建，之后不再重复 ensure", async () => {
  const serverId = "srv_recover";
  // 对应 daemon 重启、relay 断线后的典型状态：listener 和端口还在，tunnel 已经断开，等下一次 ensure 重建。
  let tunnelStatus = "reconnecting";
  const desktop = createDesktop(serverId, {
    browser: {
      getHostProxyStatus: async () => proxySnapshot(serverId, { status: tunnelStatus }),
      ensureHostProxy: async () => {
        tunnelStatus = "ready";
        return proxySnapshot(serverId);
      },
    },
  });
  Object.assign(desktop.snapshot, offlineSnapshotFields());

  assert.equal((await maintainHostProxy(serverId, { runtime: desktop.runtime })).state, "waiting");
  assert.equal(desktop.calls.status, 0, "host 离线时连状态都不用查");
  assert.equal(desktop.calls.ensure.length, 0, "host 离线时不应启动");

  Object.assign(desktop.snapshot, onlineSnapshot(serverId));
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.deepEqual(desktop.calls.ensure, [
    { serverId, target: relayTarget(serverId), forceReconnect: true },
  ]);

  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.equal(desktop.calls.ensure.length, 1, "恢复之后不应每轮都 forceReconnect");
});

test("host 恢复上线时 tunnel 已经是 ready（Paseo 的浏览器桥刚强制重连过）就不再 ensure", async () => {
  const serverId = "srv_recover_tracked";
  // 这个 host 打开过内置浏览器，Paseo 自己的恢复逻辑在 host 上线的瞬间已经 forceReconnect 过一次；
  // 5 秒一次的轮询晚到的这一轮如果再来一次，会把刚建好的 tunnel 和上面的流再断一次。
  let tunnelStatus = null;
  const desktop = createDesktop(serverId, {
    browser: {
      getHostProxyStatus: async () =>
        tunnelStatus === null ? null : proxySnapshot(serverId, { status: tunnelStatus }),
      ensureHostProxy: async () => {
        tunnelStatus = "ready";
        return proxySnapshot(serverId);
      },
    },
  });
  assert.equal((await maintainHostProxy(serverId, { runtime: desktop.runtime })).state, "ready");
  Object.assign(desktop.snapshot, offlineSnapshotFields());
  assert.equal((await maintainHostProxy(serverId, { runtime: desktop.runtime })).state, "waiting");

  tunnelStatus = "ready";
  Object.assign(desktop.snapshot, onlineSnapshot(serverId));
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.equal(desktop.calls.status, 2, "恢复后仍要查一次状态");
  assert.equal(desktop.calls.ensure.length, 1, "tunnel 已经是 ready 时恢复上线不应再 ensure");
});

test("插件实例的第一个远程轮次赶上恢复上线且 tunnel 已经是 ready 时，只同步 target，不强制重连", async () => {
  const serverId = "srv_first_round_on_recovery";
  // 实例在 host 离线期间加载，第一次看到它在线时 Paseo 已经强制重连过 tunnel；这一轮要补上 target 同步，
  // 但不能带 forceReconnect，否则会把刚建好的 tunnel 再断一次。
  const desktop = createDesktop(serverId, {
    browser: {
      getHostProxyStatus: async () => proxySnapshot(serverId),
      ensureHostProxy: async () => proxySnapshot(serverId),
    },
  });
  Object.assign(desktop.snapshot, offlineSnapshotFields());
  assert.equal((await maintainHostProxy(serverId, { runtime: desktop.runtime })).state, "waiting");

  Object.assign(desktop.snapshot, onlineSnapshot(serverId));
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.deepEqual(desktop.calls.ensure, [{ serverId, target: relayTarget(serverId) }]);

  await maintainHostProxy(serverId, { runtime: desktop.runtime });
  assert.equal(desktop.calls.ensure.length, 1, "同步过之后不应每轮都 ensure");
});

test("活跃连接切换后把新 target 交给主进程，即使两次轮询看到的都是 online", async () => {
  const serverId = "srv_switch_target";
  // 主进程里的条目按最近一次 ensure 的 target 重连；还没 ensure 过时条目不存在。
  let entryTarget = null;
  const desktop = createDesktop(serverId, {
    host: twoRelayHost(serverId),
    browser: {
      getHostProxyStatus: async () => (entryTarget === null ? null : proxySnapshot(serverId)),
      ensureHostProxy: async (input) => {
        entryTarget = input.target;
        return proxySnapshot(serverId);
      },
    },
  });

  await maintainHostProxy(serverId, { runtime: desktop.runtime });
  assert.deepEqual(entryTarget, relayTarget(serverId));
  assert.equal(desktop.calls.ensure.length, 1);

  // Paseo 切连接时会短暂经过 connecting，5 秒一次的轮询可以直接看到切换前后的 online。
  switchToBackup(desktop.snapshot);
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.deepEqual(desktop.calls.ensure.slice(1), [{ serverId, target: backupTarget(serverId) }]);
  assert.deepEqual(entryTarget, backupTarget(serverId));

  // target 没再变时回到只查状态。
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.equal(desktop.calls.ensure.length, 2);
});

test("轮询看到切换过程中的 connecting 时，上线后用新 target ensure", async () => {
  const serverId = "srv_switch_seen_connecting";
  const desktop = createDesktop(serverId, { host: twoRelayHost(serverId) });

  await maintainHostProxy(serverId, { runtime: desktop.runtime });
  switchToBackup(desktop.snapshot, { online: false });
  assert.equal((await maintainHostProxy(serverId, { runtime: desktop.runtime })).state, "waiting");

  desktop.snapshot.connectionStatus = "online";
  await maintainHostProxy(serverId, { runtime: desktop.runtime });
  assert.deepEqual(desktop.calls.ensure, [
    { serverId, target: relayTarget(serverId) },
    { serverId, target: backupTarget(serverId), forceReconnect: true },
  ]);
});

test("切到本机直连再切回同一个远程连接时不算 target 变化", async () => {
  const serverId = "srv_switch_local_back";
  const snapshot = onlineSnapshot(serverId);
  const desktop = createDesktop(serverId, {
    snapshot,
    browser: { getHostProxyStatus: async () => proxySnapshot(serverId) },
  });
  // 第一轮：条目已就绪，仍要把这个实例的 target 交给主进程一次。
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.equal(desktop.calls.ensure.length, 1);

  // 远程连接还在，只是还没连上：这一轮记下 target，等待。
  snapshot.connectionStatus = "connecting";
  assert.equal((await maintainHostProxy(serverId, { runtime: desktop.runtime })).state, "waiting");

  // 用户切到本机连接：不需要代理。
  Object.assign(snapshot, {
    activeConnection: { type: "directSocket", endpoint: "/tmp/daemon.sock", display: "socket" },
    activeConnectionId: "conn-sock",
    connectionStatus: "online",
  });
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "not-needed",
  });

  // 又切回原来的远程连接：代理还在、target 相同，只查状态。
  Object.assign(snapshot, onlineSnapshot(serverId));
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.equal(desktop.calls.ensure.length, 1, "target 没变时不应重新 ensure");
  assert.equal(desktop.calls.status, 2, "只有两个就绪的远程轮次查状态");
});

test("host 离线期间换了活跃连接：恢复上线且 tunnel 已就绪时只把新 target 交给主进程，不强制重连", async () => {
  const serverId = "srv_recover_switched";
  let entryTarget = null;
  const desktop = createDesktop(serverId, {
    host: twoRelayHost(serverId),
    browser: {
      getHostProxyStatus: async () => (entryTarget === null ? null : proxySnapshot(serverId)),
      ensureHostProxy: async (input) => {
        entryTarget = input.target;
        return proxySnapshot(serverId);
      },
    },
  });
  await maintainHostProxy(serverId, { runtime: desktop.runtime });
  assert.deepEqual(entryTarget, relayTarget(serverId));

  // 离线期间远程连接还在，轮询记下的 target 仍是切走前的那一条。
  Object.assign(desktop.snapshot, offlineSnapshotFields());
  assert.equal((await maintainHostProxy(serverId, { runtime: desktop.runtime })).state, "waiting");
  Object.assign(desktop.snapshot, onlineSnapshot(serverId));
  switchToBackup(desktop.snapshot);

  // 恢复上线时 tunnel 已经是 ready：主进程发现 target 不同会自己换线路，这里不带 forceReconnect。
  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), {
    state: "ready",
    socksPort: 41234,
  });
  assert.deepEqual(desktop.calls.ensure.slice(1), [{ serverId, target: backupTarget(serverId) }]);
});

test("停掉之后才等到状态查询结果的检查在 ensure 之前放弃", async () => {
  const serverId = "srv_abort_before_ensure";
  const abort = new AbortController();
  let finishStatus;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const desktop = createDesktop(serverId, {
    browser: {
      // 状态查询迟迟不返回，退出清理先跑完了；查询期间插件实例被停掉。
      getHostProxyStatus: () => {
        markStarted();
        return new Promise((resolve) => {
          finishStatus = resolve;
        });
      },
      ensureHostProxy: ensureMustNotRun("插件实例已经停止"),
    },
  });
  const pending = maintainHostProxy(serverId, { runtime: desktop.runtime, signal: abort.signal });
  await started;
  abort.abort();
  finishStatus(null);

  const outcome = await pending;
  assert.equal(outcome.state, "waiting");
  assert.match(outcome.message, /已经停止/);
  assert.equal(desktop.calls.ensure.length, 0, "退出清理释放代理之后不能再 ensure");
});

test("本机 host 不启动 host 代理", async () => {
  const serverId = "srv_local";
  const desktop = createDesktop(serverId, {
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

  assert.deepEqual(await maintainHostProxy(serverId, { runtime: desktop.runtime }), { state: "not-needed" });
  assert.equal(desktop.calls.status, 0);
  assert.equal(desktop.calls.ensure.length, 0);
  assert.equal(desktop.calls.release.length, 0);
});

test("桌面端还没有这个 host 时等待，不启动也不释放", async () => {
  const serverId = "srv_missing_host";
  const desktop = createDesktop(serverId, { host: null });

  const outcome = await maintainHostProxy(serverId, { runtime: desktop.runtime });
  assert.equal(outcome.state, "waiting");
  assert.match(outcome.message, /还没有这个 host/);
  assert.equal(desktop.calls.status, 0);
  assert.equal(desktop.calls.ensure.length, 0);
  assert.equal(desktop.calls.release.length, 0);
});

test("桌面端不提供 host 代理接口或 host runtime store 时返回 unsupported", async () => {
  const cases = [
    { name: "没有 preload 桥", options: { bridge: null }, expect: /不提供 host 代理接口/ },
    { name: "没有 host runtime store", options: { store: null }, expect: /host runtime store/ },
  ];
  for (const [index, item] of cases.entries()) {
    const serverId = `srv_no_endpoint_${index}`;
    const desktop = createDesktop(serverId, item.options);
    const outcome = await maintainHostProxy(serverId, { runtime: desktop.runtime });
    assert.equal(outcome.state, "unsupported", item.name);
    assert.match(outcome.message, item.expect, item.name);
    assert.deepEqual(desktop.calls, { status: 0, ensure: [], release: [] }, item.name);
  }
});

test("host runtime store 读不出来或结构不符时返回 unsupported", async () => {
  const cases = [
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
    // 每个用例用独立的 serverId，避免上一轮的观察记录影响判定。
    const serverId = `srv_broken_${index}`;
    const desktop = createDesktop(serverId, item.options(serverId));
    const outcome = await maintainHostProxy(serverId, { runtime: desktop.runtime });
    assert.equal(outcome.state, "unsupported", item.name);
    assert.match(outcome.message, item.expect, item.name);
    assert.equal(desktop.calls.ensure.length, 0, item.name);
    assert.equal(desktop.calls.release.length, 0, item.name);
  }
});

test("ensure 返回异常或抛错时报告 error", async () => {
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
    const desktop = createDesktop(serverId, { browser: { ensureHostProxy: item.ensureHostProxy } });
    const outcome = await maintainHostProxy(serverId, { runtime: desktop.runtime });
    assert.equal(outcome.state, "error", item.name);
    assert.match(outcome.message, item.expect, item.name);
    assert.equal(desktop.calls.ensure.length, 1, item.name);
  }
});

// ---------- releaseHostProxyIfHostGone ----------

test("插件退出时 host 已不在列表里就释放它的 host 代理", async () => {
  const serverId = "srv_release_gone";
  const desktop = createDesktop(serverId, { host: null });

  await releaseHostProxyIfHostGone(serverId, desktop.runtime);
  assert.deepEqual(desktop.calls.release, [serverId]);
});

test("插件退出时 host 还在列表里就不释放，留给下一个插件实例复用", async () => {
  const serverId = "srv_release_kept";
  const desktop = createDesktop(serverId);

  await releaseHostProxyIfHostGone(serverId, desktop.runtime);
  assert.deepEqual(desktop.calls.release, []);
});

test("判断不了 host 是否还在时不释放", async () => {
  const cases = [
    { name: "没有 preload 桥", options: { bridge: null } },
    { name: "没有 host runtime store", options: { store: null } },
    {
      name: "getHosts 抛错",
      options: {
        store: {
          getHosts: () => {
            throw new Error("boom");
          },
          getSnapshot: () => null,
        },
      },
    },
    {
      name: "getHosts 返回的不是数组",
      options: { store: { getHosts: () => ({}), getSnapshot: () => null } },
    },
  ];
  for (const item of cases) {
    const desktop = createDesktop("srv_release_unknown", item.options);
    await releaseHostProxyIfHostGone("srv_release_unknown", desktop.runtime);
    assert.deepEqual(desktop.calls.release, [], item.name);
  }
});

test("释放失败时不抛错", async () => {
  const serverId = "srv_release_fails";
  const desktop = createDesktop(serverId, {
    host: null,
    browser: {
      releaseHostProxy: async () => {
        throw new Error("IPC 断开");
      },
    },
  });

  // 清理路径上的调用是 void 的；这里 reject 的话测试会因为未处理的拒绝而失败。
  await releaseHostProxyIfHostGone(serverId, desktop.runtime);
  assert.deepEqual(desktop.calls.release, [serverId]);
});
