import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  resolveLinkSocketPath,
  resolveSshAgentSocketPath,
} from "./.build/server/local-socket.js";

function homeHash(home) {
  return createHash("sha256").update(home).digest("hex").slice(0, 16);
}

test("link socket 路径与 client-bridge 的规则一致", () => {
  if (process.platform === "win32") {
    const a = resolveLinkSocketPath("C:\\paseo-a");
    const b = resolveLinkSocketPath("C:\\paseo-b");
    assert.equal(a, `\\\\.\\pipe\\paseo-client-bridge-link-${homeHash("C:\\paseo-a")}`);
    assert.equal(b, `\\\\.\\pipe\\paseo-client-bridge-link-${homeHash("C:\\paseo-b")}`);
    assert.notEqual(a, b);
    return;
  }
  assert.equal(
    resolveLinkSocketPath("/tmp/paseo-a"),
    path.join("/tmp/paseo-a", "client-bridge", "link.sock"),
  );
  const longHome = path.join("/tmp", "p".repeat(120));
  const fallback = resolveLinkSocketPath(longHome);
  assert.equal(
    fallback,
    path.join(tmpdir(), `paseo-${process.getuid()}`, `client-bridge-link-${homeHash(longHome)}.sock`),
  );
});

test("ssh-agent socket 路径放在各自的 Paseo home 下", () => {
  if (process.platform === "win32") {
    const a = resolveSshAgentSocketPath("C:\\paseo-a");
    const b = resolveSshAgentSocketPath("C:\\paseo-b");
    assert.equal(a, `\\\\.\\pipe\\paseo-ssh-agent-bridge-${homeHash("C:\\paseo-a")}`);
    assert.notEqual(a, b);
    return;
  }
  assert.equal(
    resolveSshAgentSocketPath("/tmp/paseo-a"),
    path.join("/tmp/paseo-a", "ssh-agent-bridge", "ssh-agent.sock"),
  );
  const longHome = path.join("/tmp", "p".repeat(120));
  const fallback = resolveSshAgentSocketPath(longHome);
  assert.equal(
    fallback,
    path.join(
      tmpdir(),
      `paseo-${process.getuid()}`,
      `ssh-agent-bridge-${homeHash(longHome)}.sock`,
    ),
  );
});
