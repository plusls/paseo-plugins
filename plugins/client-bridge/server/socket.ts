import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// sun_path 包含结尾的 NUL，Linux 最多 107 字节，macOS 最多 103 字节。
const MAX_SOCKET_PATH_BYTES = process.platform === "darwin" ? 103 : 107;

/**
 * link service 的 socket 路径按 Paseo home 区分，避免同一用户的多个 daemon 互相覆盖。
 * 这个算法必须与 plugins/ssh-agent-bridge/server/local-socket.ts 保持一致。
 */
export function resolveLinkSocketPath(home: string): string {
  const hash = createHash("sha256").update(home).digest("hex").slice(0, 16);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\paseo-client-bridge-link-${hash}`;
  }
  const primary = join(home, "client-bridge", "link.sock");
  if (Buffer.byteLength(primary) <= MAX_SOCKET_PATH_BYTES) return primary;
  const uid = process.getuid?.() ?? "user";
  return join(tmpdir(), `paseo-${uid}`, `client-bridge-link-${hash}.sock`);
}

export function prepareSocketDir(dir: string): void {
  let created = false;
  try {
    // 非递归 mkdir 在路径已存在（包括符号链接）时抛 EEXIST，不会跟随链接。
    mkdirSync(dir, { mode: 0o700 });
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // 只修正本次创建目录的权限；共享的 /tmp 下已存在的目录一律不改权限。
  if (created) chmodSync(dir, 0o700);
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (uid !== undefined && stat.uid !== uid) ||
    (stat.mode & 0o777) !== 0o700
  ) {
    throw new Error(`socket 目录不安全（需要当前用户拥有的 0700 真实目录）：${dir}`);
  }
}
