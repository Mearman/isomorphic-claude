import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Plugin } from "vite";
import { ISOLATION_HEADERS } from "./isolation.ts";
import {
  ANTHROPIC_UPSTREAM,
  DEFAULT_NODE_HTTP_POLICY,
  anthropicPath,
  PLATFORM_UPSTREAM,
  gatewayTarget,
  handleUpgrade,
  isAgentUrl,
  isAnthropicUrl,
  isGatewayUrl,
  isNodeHttpUrl,
  isPlatformHelloUrl,
  nodeHttpTarget,
  proxyNodeHttp,
  proxyPlatformHello,
  proxyToAnthropic,
  proxyToGateway,
  refuse,
  refuseNodeHttp,
} from "./proxy.ts";

/**
 * A Vite plugin that lets `vite dev` and `vite preview` run the page the way the repository's own server does: the three cross-origin isolation headers (set natively through `server.headers` and `preview.headers`, and again on the responses this plugin answers itself), the `/anthropic` relay to the Anthropic API (a fixed host, the browser origin dropped), the `/platform-hello` relay of the sign-in service's connectivity address, the `/net` relay of Node http requests under the server's default host guard (Anthropic's hosts and loopback), the loopback-only `/gw/<port>` relay with the same guard as `src/server` (ports 1024 to 65535 on 127.0.0.1, 403 for anything else, replies streamed), the `/agent/<port>` WebSocket relay to a sandbox agent under the same guard (Vite's own upgrades, such as its hot reload socket, are left to it), and the built bundle served from the site root (a 404 saying how to build it when it does not exist).
 * Vite's own `server.proxy` cannot do the relay: its target is fixed and it has no port allow-list.
 */
export function gatewayRelay(): Plugin {
  const middleware = (
    request: IncomingMessage,
    response: ServerResponse,
    next: (error?: unknown) => void,
  ): void => {
    const url = request.url ?? "/";
    if (
      !isGatewayUrl(url) &&
      !isAnthropicUrl(url) &&
      !isPlatformHelloUrl(url) &&
      !isNodeHttpUrl(url)
    ) {
      next();

      return;
    }
    for (const [name, value] of Object.entries(ISOLATION_HEADERS)) response.setHeader(name, value);
    if (isNodeHttpUrl(url)) {
      const target = nodeHttpTarget(request, DEFAULT_NODE_HTTP_POLICY, request.socket.localPort);
      if (target === undefined) refuseNodeHttp(response);
      else proxyNodeHttp(request, response, target, new URL(target.origin));

      return;
    }
    if (isPlatformHelloUrl(url)) {
      proxyPlatformHello(request, response, new URL(PLATFORM_UPSTREAM));

      return;
    }
    if (isAnthropicUrl(url)) {
      const path = anthropicPath(url);
      if (path === undefined) refuse(response);
      else proxyToAnthropic(request, response, new URL(ANTHROPIC_UPSTREAM), path);

      return;
    }
    const target = gatewayTarget(url);
    if (target === undefined) refuse(response);
    else proxyToGateway(request, response, target);
  };

  const agentUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (isAgentUrl(request.url ?? "/")) handleUpgrade(request, socket, head);
  };

  return {
    name: "gateway-relay",
    config: () => ({
      server: { headers: { ...ISOLATION_HEADERS } },
      preview: { headers: { ...ISOLATION_HEADERS } },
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
