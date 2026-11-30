import type { PluginClientContext } from "@getpaseo/plugin/client";
import { startClientBridge } from "./client/controller";
import {
  desktopBridgeAvailable,
  desktopBridgePlatform,
  getDesktopProblem,
  readHelperReadyFile,
  readHostProxyInfo,
} from "./client/desktop";
import {
  maintainHostProxy as maintainDesktopHostProxy,
  releaseHostProxyIfHostGone as releaseDesktopHostProxyIfHostGone,
} from "./client/host-proxy";
import { ClientBridgePanel } from "./client/panel";
import { subscribeUserActivity } from "./client/web";

export default function contribute(client: PluginClientContext) {
  // 插件安装在自己的 host 上；hosts.list().self 就是本 daemon 的 serverId，
  // 用它读写桌面端为该 host 维护的本地 SOCKS5。
  let serverIdPromise: Promise<string | null> | null = null;
  function readServerId(): Promise<string | null> {
    serverIdPromise ??= client.paseo.hosts
      .list()
      .then((directory) => directory.self.serverId)
      .catch(() => {
        serverIdPromise = null;
        return null;
      });
    return serverIdPromise;
  }

  const stopBridge = startClientBridge(client, {
    desktopAvailable: desktopBridgeAvailable,
    platform: desktopBridgePlatform,
    readReady: readHelperReadyFile,
    getProblem: getDesktopProblem,
    readHostProxy: async () => {
      const serverId = await readServerId();
      return serverId ? readHostProxyInfo(serverId) : null;
    },
    subscribeActivity: subscribeUserActivity,
    maintainHostProxy: async ({ signal }) => {
      const serverId = await readServerId();
      if (!serverId) {
        return { state: "waiting", message: "暂时拿不到 daemon 的 serverId，下一轮重试" };
      }
      return await maintainDesktopHostProxy(serverId, { signal });
    },
    fetch: (input, init) => fetch(input, init),
  });
  const removePanel = client.addWorkspacePanel({
    id: "status",
    title: "Client Bridge",
    icon: "Plug",
    Component: ClientBridgePanel,
  });

  return () => {
    removePanel();
    stopBridge();
    // host 被移除时 Paseo 会停掉这个插件实例，轮询等不到那一轮，插件启动的 host 代理在这里释放；host 还在时不动它。
    void readServerId().then((serverId) => {
      if (serverId) return releaseDesktopHostProxyIfHostGone(serverId);
    });
  };
}
