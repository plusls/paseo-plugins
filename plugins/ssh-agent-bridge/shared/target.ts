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

// helper 的 ready.json 由 client-bridge 的 helper 写入；适配器读取 ssh-agent 目标和
// helperId。helperId 与 client-bridge 订阅使用的 clientId 相同，server 用它把
// 目标上报方和 tunnel 执行方绑定到同一个 helper。
export const helperSshAgentReadySchema = z.object({
  version: z.number().int().positive(),
  helperId: z.string().min(16).max(64),
  sshAgentTarget: clientTargetSchema.nullable(),
});

export type HelperSshAgentReady = z.infer<typeof helperSshAgentReadySchema>;

export const sshAgentTargetInputSchema = z.object({
  clientId: z.string().min(1),
  target: clientTargetSchema,
});

export const sshAgentTargetSubscription = defineSubscription({
  name: "ssh-agent-bridge.target",
  input: sshAgentTargetInputSchema,
  // 目标变化通过重新订阅传递；事件只用于确认订阅已经建立。
  event: z.object({ type: z.literal("status") }),
});
