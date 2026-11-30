import { Platform } from "react-native";
import {
  helperSshAgentReadySchema,
  type ClientTarget,
  type SshAgentPlatform,
} from "../shared/target";
import { helperResponds } from "./helper-health";

/**
 * 这里访问 Paseo 桌面应用的私有桥，不在公开 SDK 里：
 * - desktop_daemon_status 只为拿桌面端的 Paseo home；
 * - read_file_base64 只允许读取 <paseoHome>/desktop-attachments 下的文件。
 *
 * client-bridge 的 helper 在 desktop-attachments/client-helper 放了一个指向 ready 目录的
 * 窄链接，因此适配器可以读到 ready.json 里的 sshAgentTarget，读不到 helper 的日志和配置。
 * 这个读取方式依赖 Paseo 的路径检查只做字符串前缀匹配；Paseo 以后若改成解析 realpath，
 * 需要改用 helper 直接写 attachments 或手动配置。
 */

interface PaseoDesktopBridge {
  platform?: string;
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}

const DESKTOP_DAEMON_STATUS = "desktop_daemon_status";
const READ_FILE_BASE64 = "read_file_base64";

let cachedPaseoHome: string | null = null;

function bridge(): PaseoDesktopBridge | null {
  if (Platform.OS !== "web") return null;
  const candidate = (globalThis as { paseoDesktop?: PaseoDesktopBridge }).paseoDesktop;
  return candidate && typeof candidate.invoke === "function" ? candidate : null;
}

export function desktopBridgeAvailable(): boolean {
  return bridge() !== null;
}

/** 桌面桥所在的真实 OS；网页客户端或桥没有上报平台时返回 null。 */
export function desktopBridgePlatform(): SshAgentPlatform | null {
  const platform = bridge()?.platform;
  return platform === "win32" || platform === "darwin" || platform === "linux" ? platform : null;
}

function decodeBase64Utf8(base64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
}

async function resolvePaseoHome(bridgeHost: PaseoDesktopBridge): Promise<string> {
  if (cachedPaseoHome) return cachedPaseoHome;
  const status = await bridgeHost.invoke!(DESKTOP_DAEMON_STATUS);
  const home =
    status && typeof status === "object" && typeof (status as { home?: unknown }).home === "string"
      ? (status as { home: string }).home
      : null;
  if (!home) throw new Error("无法从桌面桥取得 Paseo home");
  cachedPaseoHome = home;
  return home;
}

/**
 * 读取 helper 写下的 ssh-agent 目标和 helperId；helper 未运行、不再应答 /health 或桌面桥不可用时返回 null。
 * ready.json 可能是 helper 被强杀后留下的，所以读成之后还要确认 helper 真的在应答，见 helper-health.ts。
 */
export async function readSshAgentTarget(): Promise<{
  helperId: string;
  target: ClientTarget | null;
} | null> {
  const desktop = bridge();
  if (!desktop) return null;
  try {
    const home = await resolvePaseoHome(desktop);
    const separator = desktop.platform === "win32" ? "\\" : "/";
    const readyPath = [home, "desktop-attachments", "client-helper", "ready.json"].join(separator);
    const base64 = await desktop.invoke!(READ_FILE_BASE64, { path: readyPath });
    if (typeof base64 !== "string") throw new Error("桌面桥返回了非字符串内容");
    const raw: unknown = JSON.parse(decodeBase64Utf8(base64));
    const parsed = helperSshAgentReadySchema.safeParse(raw);
    if (!parsed.success) return null;
    if (!(await helperResponds(parsed.data))) return null;
    return { helperId: parsed.data.helperId, target: parsed.data.sshAgentTarget };
  } catch {
    // 文件不存在代表 helper 没启动，是正常状态；其他失败也只会让适配器回退到本机 agent。
    return null;
  }
}
