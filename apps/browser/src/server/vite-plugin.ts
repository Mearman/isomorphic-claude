import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Plugin } from "vite";
import { ISOLATION_HEADERS } from "./isolation.ts";
import {
  ANTHROPIC_UPSTREAM,
  anthropicPath,
  gatewayTarget,
  isAnthropicUrl,
  isGatewayUrl,
  proxyToAnthropic,
  proxyToGateway,
  refuse,
} from "./proxy.ts";
import { contentTypeOf } from "./server.ts";

/** The status of a successful reply. */
const OK = 200;

/** The status of a bundle file that has not been built. */
const NOT_FOUND = 404;

/** What a request for a bundle file that has not been built is told, since Vite would otherwise answer it with the page and the runner would fail parsing HTML. */
const NOT_BUILT = "not built: run `pnpm run build:bundle` with Claude Code installed";

/** The bundle files the built page loads from the site root, and where under the bundle directory each one is. */
const BUNDLE_ROUTES: Readonly<Record<string, string>> = {
  "/cli.browser.mjs": "cli.browser.mjs",
  "/assets.json": "assets.json",
};

/** Options of `gatewayRelay`. */
export interface GatewayRelayOptions {
  /** Where `cli.browser.mjs` and `assets.json` are served from, when they exist; defaults to `dist` under the working directory. */
  readonly bundleDir?: string;
}

/** The request's path without its query string. */
function pathOf(url: string): string {
  const query = url.indexOf("?");

  return query === -1 ? url : url.slice(0, query);
}

/** Serves one bundle file, or answers nothing and returns false when it does not exist. */
async function serveBundleFile(
  file: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const info = await stat(file).then(
    (found) => (found.isFile() ? found : undefined),
    () => undefined,
  );
  if (info === undefined) return false;
  response.writeHead(OK, { "content-type": contentTypeOf(file), "content-length": info.size });
  if (request.method === "HEAD") {
    response.end();

    return true;
  }
  await pipeline(createReadStream(file), response);

  return true;
}

/**
 * A Vite plugin that lets `vite dev` and `vite preview` run the page the way the repository's own server does: the three cross-origin isolation headers (set natively through `server.headers` and `preview.headers`, and again on the responses this plugin answers itself), the `/anthropic` relay to the Anthropic API (a fixed host, the browser origin dropped) and the loopback-only `/gw/<port>` relay with the same guard as `src/server` (ports 1024 to 65535 on 127.0.0.1, 403 for anything else, replies streamed), and the built bundle served from the site root (a 404 saying how to build it when it does not exist).
 * Vite's own `server.proxy` cannot do the relay: its target is fixed and it has no port allow-list.
 */
export function gatewayRelay(options: Readonly<GatewayRelayOptions> = {}): Plugin {
  const bundleDir = resolve(options.bundleDir ?? "dist");
  const middleware = (
    request: IncomingMessage,
    response: ServerResponse,
    next: (error?: unknown) => void,
  ): void => {
    const url = request.url ?? "/";
    const bundleFile = BUNDLE_ROUTES[pathOf(url)];
    if (!isGatewayUrl(url) && !isAnthropicUrl(url) && bundleFile === undefined) {
      next();

      return;
    }
    for (const [name, value] of Object.entries(ISOLATION_HEADERS)) response.setHeader(name, value);
    if (bundleFile !== undefined) {
      serveBundleFile(resolve(bundleDir, bundleFile), request, response).then((served) => {
        if (served) return;
        response.writeHead(NOT_FOUND, { "content-type": "text/plain; charset=utf-8" });
        response.end(NOT_BUILT);
      }, next);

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

  return {
    name: "gateway-relay",
    config: () => ({
      server: { headers: { ...ISOLATION_HEADERS } },
      preview: { headers: { ...ISOLATION_HEADERS } },
    }),
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}
