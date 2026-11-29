import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { clientTargetSchema } from "./target";

// overrides 的键是 helper 上报的 helperId，值是用户强制指定的目标；null 表示使用 helper
// 自动发现的目标。按 host 保存，因为合并和转发都发生在 daemon 侧。
export const sshAgentTargetSettings = defineSettings({
  id: "targets",
  scope: "host",
  version: 1,
  schema: z.object({
    overrides: z.record(z.string(), clientTargetSchema.nullable()).default({}),
  }),
});
