import { homedir } from "node:os";
import { resolve } from "node:path";

/** 与 Paseo 的 resolvePaseoHome 保持一致，用于找到 daemon 自己的数据目录。 */
export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME ?? "~/.paseo";
  if (raw === "~") return resolve(homedir());
  if (raw.startsWith("~/")) return resolve(homedir(), raw.slice(2));
  return resolve(raw);
}
