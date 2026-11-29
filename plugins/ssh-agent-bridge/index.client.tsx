import type { PluginClientContext } from "@getpaseo/plugin/client";
import { startSshAgentTarget } from "./client/controller";
import { desktopBridgeAvailable, readSshAgentTarget } from "./client/desktop";
import { SshAgentTargetSettingsScreen } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  const stop = startSshAgentTarget(client, {
    desktopAvailable: desktopBridgeAvailable,
    readTarget: readSshAgentTarget,
  });
  const removeSettings = client.addSettingsScreen({
    id: "settings",
    title: "ssh-agent 目标",
    icon: "KeyRound",
    Component: SshAgentTargetSettingsScreen,
  });
  return () => {
    removeSettings();
    stop();
  };
}
