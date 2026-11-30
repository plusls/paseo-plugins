import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// 与 client-bridge/shared/link.ts 的 clientTargetSchema 保持一致的线上格式。
// 两个插件的 server 是独立子进程，只能通过结构化数据交换目标。
export const clientTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("tcp"),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
  }),
  z.object({ kind: z.literal("pipe"), path: z.string().min(1) }),
  z.object({ kind: z.literal("unix"), path: z.string().min(1) }),
]);

export type ClientTarget = z.infer<typeof clientTargetSchema>;

export type SshAgentPlatform = "win32" | "darwin" | "linux";

export function targetLabel(target: ClientTarget): string {
  switch (target.kind) {
    case "tcp":
      return `tcp://${target.host}:${target.port}`;
    case "pipe":
    case "unix":
      return target.path;
  }
}

/**
 * 设置页只接受路径输入：Windows 上以 \\.\pipe\ 开头的按命名管道，其余按 Unix socket；
 * 其他平台一律按 Unix socket。设置页不提供 TCP 目标。
 */
export function parseSshAgentPath(path: string, platform: SshAgentPlatform | null): ClientTarget {
  if (platform === "win32" && path.startsWith("\\\\.\\pipe\\")) {
    return { kind: "pipe", path };
  }
  return { kind: "unix", path };
}

// helper 的 ready.json 由 client-bridge 的 helper 写入。适配器读取 ssh-agent 目标和 helperId，
// 并用 port、pid、token 向 /health 确认 helper 还在应答（见 client/helper-health.ts）。
// helperId 与 client-bridge 订阅使用的 clientId 相同，server 用它把目标上报方和 tunnel 执行方绑定到同一个 helper。
// token 只在内存里用于这次健康检查，不进入状态、日志和面板。
export const helperSshAgentReadySchema = z.object({
  version: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().positive(),
  token: z.string().min(32),
  helperId: z.string().min(16).max(64),
  sshAgentTarget: clientTargetSchema.nullable(),
});

export type HelperSshAgentReady = z.infer<typeof helperSshAgentReadySchema>;

// target 允许为 null：helper 没有发现可用 agent 时客户端仍然订阅，daemon 侧可能用
// 设置里的覆盖值替换它。只有 helper 本身不可用时客户端才释放订阅。
export const sshAgentTargetInputSchema = z.object({
  clientId: z.string().min(1),
  target: clientTargetSchema.nullable(),
});

export const sshAgentTargetSubscription = defineSubscription({
  name: "ssh-agent-bridge.target",
  input: sshAgentTargetInputSchema,
  // 目标变化通过重新订阅传递；事件只用于确认订阅已经建立。
  event: z.object({ type: z.literal("status") }),
});
