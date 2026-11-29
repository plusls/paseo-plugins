import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createClientLink } from "./server/link";
import { resolvePaseoHome } from "./server/paseo-home";
import { createLinkService } from "./server/service";

export default function contribute(server: PluginServerContext) {
  const link = createClientLink(server);
  const service = createLinkService(link, { home: resolvePaseoHome(process.env) });
  link.setServicePath(service.socketPath);

  return () => {
    service.close();
    link.close();
  };
}
