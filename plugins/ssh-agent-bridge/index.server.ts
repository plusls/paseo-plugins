import type { PluginServerContext } from "@getpaseo/plugin/server";
import { sshAgentTargetSettings } from "./shared/settings";
import { createSshAgentBridge } from "./server/adapter";
import { injectSshAgentEnv } from "./server/hook-env";
import { queryActiveClient } from "./server/link-client";
import { resolveLinkSocketPath, resolveSshAgentSocketPath } from "./server/local-socket";
import { resolvePaseoHome } from "./server/paseo-home";
import {
  createSshAgentTargetTracker,
  type SshAgentTargetOverrides,
} from "./server/target";

export default function contribute(server: PluginServerContext) {
  const home = resolvePaseoHome(process.env);

  // 设置由 server 缓存在内存里，适配器每次连接假 socket 时同步读取，不额外走 RPC。
  const settings = server.registerSettings(sshAgentTargetSettings);
  let overrides: SshAgentTargetOverrides = {};
  let receivedUpdate = false;
  const stopSettings = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    receivedUpdate = true;
    overrides = state.values.overrides;
  });
  void settings.read().then(
    (state) => {
      // 初始化期间若已经收到保存通知，read 拿到的是旧快照，不能覆盖缓存。
      if (state.status === "ready" && !receivedUpdate) overrides = state.values.overrides;
    },
    (error: unknown) => {
      // 读不到设置时继续用自动目标；之后保存设置仍会通过 subscribe 更新缓存。
      console.error(
        `[ssh-agent-bridge] 读取目标设置失败：${error instanceof Error ? error.message : String(error)}`,
      );
    },
  );

  const targets = createSshAgentTargetTracker(server, () => overrides);
  const linkSocketPath = resolveLinkSocketPath(home);
  const sshAgent = createSshAgentBridge({
    socketPath: resolveSshAgentSocketPath(home),
    fallbackSocketPath: process.env.SSH_AUTH_SOCK ?? null,
    linkSocketPath,
    resolveTarget: async (signal) => {
      // client-bridge 负责按最后交互选择活跃 client；这里只把它的选择映射到
      // 对应 helper 上报（或设置覆盖）的目标。
      const clientId = await queryActiveClient({ socketPath: linkSocketPath, signal });
      if (!clientId) return null;
      return targets.targetFor(clientId);
    },
  });

  const removeAgentHook = server.addHook("agent.open.before", ({ request }) =>
    injectSshAgentEnv(request, sshAgent),
  );
  const removeTerminalHook = server.addHook("terminal.create.before", ({ request }) =>
    injectSshAgentEnv(request, sshAgent),
  );

  return () => {
    removeAgentHook();
    removeTerminalHook();
    sshAgent.close();
    targets.close();
    stopSettings();
  };
}
