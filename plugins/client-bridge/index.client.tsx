import type { PluginClientContext } from "@getpaseo/plugin/client";
import { startClientBridge } from "./client/controller";
import {
  desktopBridgeAvailable,
  desktopBridgePlatform,
  getDesktopProblem,
  readHelperReadyFile,
  readHostProxyInfo,
} from "./client/desktop";
import { ClientBridgePanel } from "./client/panel";
import { subscribeUserActivity } from "./client/web";

export default function contribute(client: PluginClientContext) {
  // 插件安装在自己的 host 上；hosts.list().self 就是本 daemon 的 serverId，
  // 用它读取桌面端为该 host 维护的本地 SOCKS5。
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
  };
}
