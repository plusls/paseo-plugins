import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// 客户端能提供的原始目标。helper 拿到后直接按类型连接，不做路径授权。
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

export const clientPlatformSchema = z.enum(["win32", "darwin", "linux"]);
export type ClientPlatform = z.infer<typeof clientPlatformSchema>;

export function targetLabel(target: ClientTarget): string {
  switch (target.kind) {
    case "tcp":
      return `${target.host}:${target.port}`;
    case "pipe":
    case "unix":
      return target.path;
  }
}

// ready.json 和 /tunnel 共用的协议版本。helper 单独编译，改动时要同步
// bin/client-helper.ts 的 HELPER_VERSION；helper.test.mjs 会校验两者一致。
// 版本 4 起 helper 在 /health 上用挑战应答向命令行动作证明自己持有 token。
export const HELPER_PROTOCOL_VERSION = 4;

// helper 写入 ready.json 的结构。token 只用于本机 HTTP 鉴权，不进入日志和审计。
// sshAgentTarget 是 helper 给适配插件提供的发现信息，通用插件不读取也不转发。
// helperId 是 helper 首次启动时生成并持久化的机器标识，client-bridge 自己不用，
// 适配插件用它区分目标上报方和 tunnel 执行方，避免多个 helper 之间错配。
export const helperReadySchema = z.object({
  version: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().positive(),
  token: z.string().min(32),
  helperId: z.string().min(16).max(64),
  startedAt: z.string(),
});

export type HelperReady = z.infer<typeof helperReadySchema>;

// clientId 由桌面客户端从 ready.json 读取的 helperId 填充。helper 的多个插件客户端
// 共享同一个 ID，适配插件请求 tunnel 时也带这个 ID，daemon 才能把请求交给目标上报方。
export const clientEntrySchema = z.object({
  clientId: z.string().min(1),
  helperVersion: z.string(),
  platform: clientPlatformSchema,
  connectedAt: z.string(),
  // daemon 收到用户交互的时间戳（毫秒）；null 表示这个 client 还没有交互记录。
  // 活跃 client 按这个时间选择，重连时由 client-bridge 保留。
  // default(null) 让新版客户端仍能解析旧版 daemon 发来的状态事件。
  lastInteractionAt: z.number().int().nonnegative().nullable().default(null),
});

export type ClientEntry = z.infer<typeof clientEntrySchema>;

export const clientLinkInputSchema = z.object({
  clientId: z.string().min(1),
  helperVersion: z.string(),
  platform: clientPlatformSchema,
});

export const clientLinkStatusSchema = z.object({
  activeClientId: z.string().nullable(),
  clients: z.array(clientEntrySchema),
});

export const clientLinkSubscription = defineSubscription({
  name: "client-link.tunnel",
  input: clientLinkInputSchema,
  event: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("tunnel"),
      requestId: z.string().min(1),
      target: clientTargetSchema,
      requestedBy: z.string(),
      port: z.number().int().min(1).max(65535),
      ticket: z.string().min(1),
      // daemon 只把 ack 经可信的 Paseo 通道交给客户端；helper 用它确认对端确实是 daemon。
      ack: z.string().min(1),
    }),
    z.object({
      type: z.literal("status"),
      activeClientId: z.string().nullable(),
      clients: z.array(clientEntrySchema),
    }),
  ]),
});

export const recentTunnelSchema = z.object({
  requestId: z.string(),
  requestedBy: z.string(),
  target: clientTargetSchema,
  clientId: z.string(),
  startedAt: z.string(),
  outcome: z.enum(["pending", "connected", "failed"]),
  error: z.string().nullable(),
});

export type RecentTunnel = z.infer<typeof recentTunnelSchema>;

export const clientLinkSnapshot = defineRpc({
  name: "client-link.snapshot",
  input: z.object({}),
  output: z.object({
    activeClientId: z.string().nullable(),
    clients: z.array(clientEntrySchema),
    recentTunnels: z.array(recentTunnelSchema),
    servicePath: z.string().nullable(),
  }),
});

export type ClientLinkSnapshot = z.infer<typeof clientLinkSnapshot.output>;

export const clientLinkFail = defineRpc({
  name: "client-link.fail",
  input: z.object({
    requestId: z.string().min(1),
    message: z.string().max(500).optional(),
  }),
  output: z.object({ rejected: z.boolean() }),
});

export const clientLinkTouch = defineRpc({
  name: "client-link.touch",
  input: z.object({ clientId: z.string().min(1) }),
  output: z.object({ accepted: z.boolean() }),
});
