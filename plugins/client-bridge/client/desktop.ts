import { Platform } from "react-native";
import {
  helperReadySchema,
  type ClientPlatform,
  type HelperReady,
} from "../shared/link";
import type { HostProxyInfo } from "./controller";

/**
 * 这里访问 Paseo 桌面应用的私有桥，不在公开 SDK 里：
 * - desktop_daemon_status 只为拿桌面端的 Paseo home；
 * - read_file_base64 只允许读取 <paseoHome>/desktop-attachments 下的文件。
 *
 * helper 在 desktop-attachments/client-helper 放了一个指向 ready 目录的窄链接，
 * 因此插件只读得到 ready.json，读不到 helper 的配置和日志。路径校验按字符串前缀
 * 比较、不解析 realpath；Paseo 以后若改成解析 realpath，这个读法会失效，需要改用
 * helper 直接写 attachments 或手动配置。
 */

interface HostProxyStatus {
  status?: string;
  error?: string | null;
  socksPort?: number | null;
}

interface PaseoDesktopBridge {
  platform?: string;
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  browser?: {
    getHostProxyStatus?: (serverId: string) => Promise<HostProxyStatus | null>;
  };
}

const DESKTOP_DAEMON_STATUS = "desktop_daemon_status";
const READ_FILE_BASE64 = "read_file_base64";

let cachedPaseoHome: string | null = null;
let lastProblem: string | null = null;

function bridge(): PaseoDesktopBridge | null {
  if (Platform.OS !== "web") return null;
  const candidate = (globalThis as { paseoDesktop?: PaseoDesktopBridge }).paseoDesktop;
  return candidate && typeof candidate.invoke === "function" ? candidate : null;
}

export function desktopBridgePlatform(): ClientPlatform | null {
  const platform = bridge()?.platform;
  if (platform === "win32" || platform === "darwin" || platform === "linux") return platform;
  return null;
}

export function desktopBridgeAvailable(): boolean {
  return bridge() !== null;
}

/**
 * Paseo 桌面端为远程 host 起的本地 SOCKS5。它由 host-proxy.ts 每轮检查并按需启动，用户打开内置浏览器时
 * 也会创建；释放时机见 plugins/client-bridge/README.md 的“host 代理的自动启动”。
 * 有了它，helper 才能从 client 机器访问 daemon 宿主上的 loopback listener。
 */
export async function readHostProxyStatus(serverId: string): Promise<HostProxyStatus | null> {
  const desktop = bridge();
  const getStatus = desktop?.browser?.getHostProxyStatus;
  if (!getStatus || !desktop.browser) return null;
  try {
    return await getStatus.call(desktop.browser, serverId);
  } catch {
    return null;
  }
}

/** 整个 host 代理条目不存在（未初始化或不是桌面客户端）时返回 null。 */
export async function readHostProxyInfo(serverId: string): Promise<HostProxyInfo | null> {
  const snapshot = await readHostProxyStatus(serverId);
  if (!snapshot) return null;
  const port = snapshot.socksPort;
  return {
    socksPort: typeof port === "number" && Number.isInteger(port) && port > 0 ? port : null,
    status: typeof snapshot.status === "string" ? snapshot.status : null,
    error:
      typeof snapshot.error === "string" && snapshot.error.length > 0 ? snapshot.error : null,
  };
}

export function getDesktopProblem(): string | null {
  return lastProblem;
}

function setProblem(message: string | null): void {
  lastProblem = message;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/** 读取 helper 写下的 ready.json；helper 未运行或桌面桥不可用时返回 null。 */
export async function readHelperReadyFile(): Promise<HelperReady | null> {
  const desktop = bridge();
  if (!desktop) {
    setProblem("当前客户端不是 Paseo 桌面应用");
    return null;
  }
  try {
    const home = await resolvePaseoHome(desktop);
    const separator = desktop.platform === "win32" ? "\\" : "/";
    const readyPath = [home, "desktop-attachments", "client-helper", "ready.json"].join(separator);
    const base64 = await desktop.invoke!(READ_FILE_BASE64, { path: readyPath });
    if (typeof base64 !== "string") throw new Error("桌面桥返回了非字符串内容");
    const raw: unknown = JSON.parse(decodeBase64Utf8(base64));
    const parsed = helperReadySchema.safeParse(raw);
    if (!parsed.success) {
      setProblem("ready.json 结构不匹配，helper 可能需要更新");
      return null;
    }
    setProblem(null);
    return parsed.data;
  } catch (error) {
    // 文件不存在代表 helper 没启动，是正常状态。错误经过 IPC 序列化后没有 code 字段，
    // 只能匹配消息里的 ENOENT；其他失败原因留在 problem 里供面板展示。
    const message = errorMessage(error);
    setProblem(/ENOENT/i.test(message) ? null : message);
    return null;
  }
}
