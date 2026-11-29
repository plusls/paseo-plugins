export interface SshAgentEnvSource {
  ready: Promise<void>;
  availablePath(): string | null;
}

/**
 * 给 hook 请求注入本插件的 ssh-agent 假 socket。请求里已经有 SSH_AUTH_SOCK 时保持原样；
 * listener 启动失败或当前不可用时也不注入，避免 agent 或终端拿到一个连不上的路径。
 */
export async function injectSshAgentEnv<Request extends { env: Record<string, string> }>(
  request: Request,
  sshAgent: SshAgentEnvSource,
): Promise<Request | undefined> {
  if (request.env.SSH_AUTH_SOCK) return undefined;
  try {
    await sshAgent.ready;
  } catch {
    return undefined;
  }
  const socketPath = sshAgent.availablePath();
  if (!socketPath) return undefined;
  return { ...request, env: { ...request.env, SSH_AUTH_SOCK: socketPath } };
}
