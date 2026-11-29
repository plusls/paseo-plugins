import type { PluginClientContext } from "@getpaseo/plugin/client";
import { startClientBridge } from "./client/controller";
import {
  desktopBridgeAvailable,
  desktopBridgePlatform,
  getDesktopProblem,
  readHelperReadyFile,
} from "./client/desktop";
import { ClientBridgePanel } from "./client/panel";

export default function contribute(client: PluginClientContext) {
  const stopBridge = startClientBridge(client, {
    desktopAvailable: desktopBridgeAvailable,
    platform: desktopBridgePlatform,
    readReady: readHelperReadyFile,
    getProblem: getDesktopProblem,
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
