import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { resolveLinkSocketPath as resolveFromClientBridge } from "./.cross/client-bridge/server/socket.js";
import { resolveLinkSocketPath as resolveFromSshAgent } from "./.cross/ssh-agent-bridge/server/local-socket.js";

test("两个插件算出的 link service 路径一致", () => {
  const homes =
    process.platform === "win32"
      ? ["C:\\Users\\user\\.paseo", path.join("C:\\", "p".repeat(120))]
      : ["/tmp/paseo-a", "/home/user/.paseo", path.join("/tmp", "p".repeat(120))];

  for (const home of homes) {
    assert.equal(
      resolveFromSshAgent(home),
      resolveFromClientBridge(home),
      `link service 路径不一致：${home}`,
    );
  }
});
