/**
 * Network configuration and host allowlist policy for `provider-unkernel`: boots offline (`net: undefined`) by default and supports opt-in `fetchRoutes` / `policyBackend` or Wisp relays.
 */
import { providerError } from "providers-contract/errors.ts";
import type { ExchangeReadResult } from "providers-contract/operations.ts";
import type { AsyncCapability, RequestOf } from "providers-contract/provider.ts";
import { toAsync } from "providers-contract/adapt.ts";
import { refusedNet } from "providers-contract/refused-net.ts";
import type { FetchRoute, FetchRoutesBackend, NetBackend, NetDevice, NetSpec } from "unkernel/web";
import type { UnkernelRuntimeModule } from "./support.ts";

/** Opt-in network configuration for an Unkernel sandbox session. */
export type UnkernelNetOptions =
  | Readonly<{
      kind: "routes";
      routes: Readonly<Record<string, string>>;
      wispServers?: readonly string[];
      wispHeaders?: Readonly<Record<string, string>>;
      allowHosts?: readonly string[];
    }>
  | Readonly<{
      kind: "policy";
      policyBackend: NetDevice | NetBackend;
      fetchRoutes?: Readonly<Record<string, FetchRoute>>;
      allowHosts?: readonly string[];
      worker?: false;
    }>;

/** Resolved kernel `net` option plus optional host HTTP capability and cleanup hook. */
export interface ResolvedUnkernelNet {
  readonly kernelNet: NetDevice | NetBackend | NetSpec | undefined;
  readonly netCapability: AsyncCapability<"net">;
  readonly enabled: boolean;
  readonly close: () => void;
}

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const HEADER_SPLIT_LIMIT = 2;

function isHostAllowlisted(rawUrl: string, allowedHosts: ReadonlySet<string>): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  return allowedHosts.has(parsed.hostname.toLowerCase());
}

/**
 * Resolves Unkernel's network device (`undefined` by default so prompt-injected guest commands have zero outbound network path).
 */
export function resolveUnkernelNet(
  options: UnkernelNetOptions | undefined,
  runtime: Readonly<UnkernelRuntimeModule>,
  worker: boolean,
): ResolvedUnkernelNet {
  if (options === undefined) {
    return {
      kernelNet: undefined,
      netCapability: toAsync<"net">(refusedNet()),
      enabled: false,
      close: () => undefined,
    };
  }

  let fetchBackend: FetchRoutesBackend | undefined;
  let kernelNet: NetDevice | NetBackend | NetSpec;
  const allowSet = new Set<string>(
    (
      options.allowHosts ??
      (options.kind === "routes"
        ? Object.keys(options.routes)
        : Object.keys(options.fetchRoutes ?? {}))
    ).map((host) => host.toLowerCase()),
  );

  if (options.kind === "routes") {
    const routesRecord: Record<string, string> = { ...options.routes };
    if (worker) {
      kernelNet = {
        kind: "net",
        backend: {
          kind: "wisp",
          servers: [...(options.wispServers ?? [])],
          ...(options.wispHeaders === undefined ? {} : { headers: { ...options.wispHeaders } }),
          routes: routesRecord,
        },
      };
    } else {
      fetchBackend = runtime.fetchRoutes(undefined, routesRecord);
      kernelNet = fetchBackend;
    }
  } else if (options.fetchRoutes !== undefined) {
    const baseBackend = "connect" in options.policyBackend ? options.policyBackend : undefined;
    fetchBackend = runtime.fetchRoutes(baseBackend, { ...options.fetchRoutes });
    kernelNet = fetchBackend;
  } else {
    kernelNet = options.policyBackend;
  }

  const netCapability = createPolicyHttpNetCapability(allowSet, options);

  return {
    kernelNet,
    netCapability,
    enabled: true,
    close: () => {
      fetchBackend?.close();
    },
  };
}

function createPolicyHttpNetCapability(
  allowedHosts: ReadonlySet<string>,
  options: UnkernelNetOptions,
): AsyncCapability<"net"> {
  interface ExchangeRecord {
    head: ExchangeReadResult["head"];
    body: Uint8Array<ArrayBuffer>;
    cursor: number;
    end: boolean;
    error: ExchangeReadResult["error"];
  }

  let nextId = 1;
  const exchanges = new Map<string, ExchangeRecord>();

  const resolveUpstreamUrl = (rawUrl: string): string => {
    const parsed = new URL(rawUrl);
    if (options.kind === "routes") {
      const targetBase = options.routes[parsed.hostname];
      if (targetBase !== undefined) {
        return new URL(`${parsed.pathname}${parsed.search}`, targetBase).toString();
      }
    }

    return rawUrl;
  };

  return {
    connect: async () => Promise.reject(providerError("EACCES", "connect")),
    read: async () => Promise.reject(providerError("EBADF", "read")),
    write: async () => Promise.reject(providerError("EBADF", "write")),
    close: async () => Promise.reject(providerError("EBADF", "close")),
    fetch: async (request: Readonly<RequestOf<"net", "fetch">>) => {
      if (!isHostAllowlisted(request.url, allowedHosts)) {
        throw providerError("EACCES", "fetch", { path: request.url });
      }
      const id = `unet-${String(nextId++)}`;
      const record: ExchangeRecord = {
        head: null,
        body: new Uint8Array(0),
        cursor: 0,
        end: false,
        error: null,
      };
      exchanges.set(id, record);

      const upstream = resolveUpstreamUrl(request.url);
      const headers = new Headers();
      for (const [k, v] of request.headers) headers.append(k, v);
      const bodyInit: BodyInit | undefined =
        request.body === undefined ? undefined : new Uint8Array(request.body);
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, DEFAULT_FETCH_TIMEOUT_MS);

      void fetch(upstream, {
        method: request.method,
        headers,
        signal: controller.signal,
        ...(bodyInit === undefined ? {} : { body: bodyInit }),
      })
        .then(async (res) => {
          const buf = new Uint8Array(await res.arrayBuffer());
          const resHeaders: [string, string][] = [];
          res.headers.forEach((value, name) => {
            resHeaders.push([name, value]);
          });
          record.head = { status: res.status, statusText: res.statusText, headers: resHeaders };
          record.body = buf;
          record.end = true;
        })
        .catch((error: unknown) => {
          record.error = {
            code: "EIO",
            message: error instanceof Error ? error.message : String(error),
          };
          record.end = true;
        })
        .finally(() => {
          clearTimeout(timeout);
        });

      await Promise.resolve();

      return { id };
    },
    response: async (request: Readonly<RequestOf<"net", "response">>) => {
      const record = exchanges.get(request.id);
      if (record === undefined) throw providerError("EBADF", "response");
      if (request.cursor < 0 || request.cursor > record.body.byteLength) {
        throw providerError("EINVAL", "response");
      }
      const endOffset = Math.min(
        record.body.byteLength,
        request.cursor + (request.maxBytes ?? record.body.byteLength),
      );
      const slice = record.body.slice(request.cursor, endOffset);

      await Promise.resolve();

      return {
        head: record.head,
        body: slice,
        cursor: endOffset,
        dropped: 0,
        end: record.end && endOffset >= record.body.byteLength,
        error: record.error,
      };
    },
    certificates: async () => {
      await Promise.resolve();

      return [];
    },
  };
}

/** Parses `Host: ...` or header tuples safely. Unused export kept clean for callers. */
export function normalizeRouteHost(hostOrUrl: string): string {
  if (hostOrUrl.includes("://")) return new URL(hostOrUrl).hostname.toLowerCase();

  return hostOrUrl.split(":", HEADER_SPLIT_LIMIT)[0]?.toLowerCase() ?? "";
}
