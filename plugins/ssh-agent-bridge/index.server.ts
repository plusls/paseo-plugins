import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createSshAgentBridge } from "./server/adapter";
import { resolveLinkSocketPath, resolveSshAgentSocketPath } from "./server/local-socket";
import { resolvePaseoHome } from "./server/paseo-home";
import { createSshAgentTargetTracker } from "./server/target";

export default function contribute(server: PluginServerContext) {
  const home = resolvePaseoHome(process.env);
  const targets = createSshAgentTargetTracker(server);
  const sshAgent = createSshAgentBridge({
    socketPath: resolveSshAgentSocketPath(home),
    fallbackSocketPath: process.env.SSH_AUTH_SOCK ?? null,
    linkSocketPath: resolveLinkSocketPath(home),
    target: () => targets.activeTarget(),
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    // 已有别的来源（插件或用户配置）指定了 SSH_AUTH_SOCK 时保持原样。
    if (request.env.SSH_AUTH_SOCK) return undefined;
    try {
      await sshAgent.ready;
    } catch {
      // listener 没启动成功时不注入，避免 agent 拿到一个连不上的路径。
      return undefined;
    }
    const socketPath = sshAgent.availablePath();
    if (!socketPath) return undefined;
    return { ...request, env: { ...request.env, SSH_AUTH_SOCK: socketPath } };
  });

  return () => {
    removeOpenHook();
    sshAgent.close();
    targets.close();
  };
}
