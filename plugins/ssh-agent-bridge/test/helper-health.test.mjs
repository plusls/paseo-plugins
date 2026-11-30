import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { helperResponds } from "./.build/client/helper-health.js";

const TOKEN = "A".repeat(43);
const PID = 4242;

/** 起一个只在本用例里存在的 /health 假实现；Connection: close 让 fetch 的 keep-alive 连接不拖住 close。 */
async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  );
  return server.address().port;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  res.end(JSON.stringify(body));
}

test("helper 应答 200、ok 为 true 且 pid 与 ready.json 一致时才算在运行", { timeout: 15000 }, async (t) => {
  const requests = [];
  const port = await listen(t, (req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    sendJson(res, 200, { ok: true, pid: PID, version: 4 });
  });

  assert.equal(await helperResponds({ port, pid: PID, token: TOKEN }), true);
  assert.deepEqual(requests, [{ url: "/health", authorization: `Bearer ${TOKEN}` }]);
});

test("应答不是那个 helper 时一律按不在运行处理", { timeout: 15000 }, async (t) => {
  const cases = [
    {
      name: "token 被拒绝",
      handler: (_req, res) => sendJson(res, 401, { error: "unauthorized" }),
      probe: { token: "B".repeat(43) },
    },
    {
      name: "pid 和 ready.json 记录的进程对不上",
      handler: (_req, res) => sendJson(res, 200, { ok: true, pid: PID + 1 }),
      probe: {},
    },
    {
      name: "ok 不是 true",
      handler: (_req, res) => sendJson(res, 200, { ok: false, pid: PID }),
      probe: {},
    },
    {
      name: "应答不是 JSON",
      handler: (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
        res.end("ok");
      },
      probe: {},
    },
    {
      name: "迟迟不应答",
      handler: () => {},
      probe: { timeoutMs: 100 },
    },
  ];

  for (const item of cases) {
    const port = await listen(t, item.handler);
    const probe = { port, pid: PID, token: TOKEN, timeoutMs: 1500, ...item.probe };
    assert.equal(await helperResponds(probe), false, item.name);
  }
});

test("端口上没有服务在监听时按不在运行处理", { timeout: 15000 }, async () => {
  // 先占一个端口再放掉，保证这个端口上此刻没有监听者。
  const holder = await new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
  const port = holder.address().port;
  await new Promise((resolve) => holder.close(resolve));

  assert.equal(await helperResponds({ port, pid: PID, token: TOKEN }), false);
});
