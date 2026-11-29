import type { PluginClientContext } from "@getpaseo/plugin/client";
import { startSshAgentTarget } from "./client/controller";
import { desktopBridgeAvailable, readSshAgentTarget } from "./client/desktop";

export default function contribute(client: PluginClientContext) {
  const stop = startSshAgentTarget(client, {
    desktopAvailable: desktopBridgeAvailable,
    readTarget: readSshAgentTarget,
  });
  return () => {
    stop();
  };
}
