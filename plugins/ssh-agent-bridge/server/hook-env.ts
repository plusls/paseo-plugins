export interface SshAgentEnvSource {
  ready: Promise<void>;
  availablePath(): string | null;
}

/**
 * 给 hook 请求注入本插件的 ssh-agent 假 socket。请求的 env 覆盖里显式写了 SSH_AUTH_SOCK 时保持原样：
 * 写空字符串表示有意置空，不能当成没写而再注入。
 * listener 启动失败或当前不可用时也不注入，避免 agent 或终端拿到一个连不上的路径。
 */
export async function injectSshAgentEnv<Request extends { env: Record<string, string> }>(
  request: Request,
  sshAgent: SshAgentEnvSource,
): Promise<Request | undefined> {
  if ("SSH_AUTH_SOCK" in request.env) return undefined;
  try {
    await sshAgent.ready;
  } catch {
    return undefined;
  }
  const socketPath = sshAgent.availablePath();
  if (!socketPath) return undefined;
  return { ...request, env: { ...request.env, SSH_AUTH_SOCK: socketPath } };
}
