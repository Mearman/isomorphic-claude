import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Plugin } from "vite";
import { isRelayUrl, RELAY_HEADER, RELAY_MODE_LOCAL } from "claude-runtime/host/relay.ts";
import { ISOLATION_HEADERS } from "./isolation.ts";
import {
  gatewayTarget,
  handleRelay,
  handleUpgrade,
  isAgentUrl,
  isGatewayUrl,
  isLoopbackBridgeUrl,
  proxyToGateway,
  refuse,
  relayPolicyFrom,
} from "./proxy.ts";

/**
 * A Vite plugin that lets `vite dev` and `vite preview` run the page the way the repository's own server does: the three cross-origin isolation headers (set natively through `server.headers` and `preview.headers`, and again on the responses this plugin answers itself), the `/relay/<scheme>/<host>` host relay under the policy the environment sets (`RELAY_HOSTS`, `RELAY_ANY_HOST`), as the server reads it, the loopback-only `/gw/<port>` relay with the same guard as `src/server` (ports 1024 to 65535 on 127.0.0.1, 403 for anything else, replies streamed), the `/agent/<port>` WebSocket relay to a sandbox agent and the `/loopback/<port>` bridge to a port the CLI listens on, under the same guard (Vite's own upgrades, such as its hot reload socket, are left to it), and the built bundle served from the site root (a 404 saying how to build it when it does not exist).
 * Vite's own `server.proxy` cannot do the relay: its target is fixed and it has no port allow-list.
 */
export function gatewayRelay(): Plugin {
  const policy = relayPolicyFrom(process.env);
  const middleware = (
    request: IncomingMessage,
    response: ServerResponse,
    next: (error?: unknown) => void,
  ): void => {
    const url = request.url ?? "/";
    if (!isGatewayUrl(url) && !isRelayUrl(url)) {
      next();

      return;
    }
    for (const [name, value] of Object.entries(ISOLATION_HEADERS)) response.setHeader(name, value);
    response.setHeader(RELAY_HEADER, RELAY_MODE_LOCAL);
    if (isRelayUrl(url)) {
      handleRelay(request, response, policy);

      return;
    }
    const target = gatewayTarget(url);
    if (target === undefined) refuse(response);
    else proxyToGateway(request, response, target);
  };

  const agentUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = request.url ?? "/";
    if (isAgentUrl(url) || isLoopbackBridgeUrl(url)) handleUpgrade(request, socket, head);
  };

  return {
    name: "gateway-relay",
    config: () => ({
      server: { headers: { ...ISOLATION_HEADERS, [RELAY_HEADER]: RELAY_MODE_LOCAL } },
      preview: { headers: { ...ISOLATION_HEADERS, [RELAY_HEADER]: RELAY_MODE_LOCAL } },
    }),
    configureServer(server) {
      server.middlewares.use(middleware);
      server.httpServer?.on("upgrade", agentUpgrade);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
      server.httpServer.on("upgrade", agentUpgrade);
    },
  };
}
