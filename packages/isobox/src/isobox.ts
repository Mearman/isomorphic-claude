/**
 * Unified `createIsobox({ storage, runtime, policy })` entry point composing browser storage, Wasm tools, on-demand Unkernel Linux, remote sandbox agents, and isolated preview iframes.
 */
import type { PreviewCspOptions } from "preview-sandbox/csp.ts";
import type {
  BrokerAuditEvent,
  GuestFetchRequest,
  GuestFetchResponse,
  PreviewOperation,
  PreviewPolicy,
} from "preview-sandbox/policy-broker.ts";
import type { RedactionConfig } from "preview-sandbox/redaction.ts";
import {
  createPreviewSandbox,
  type PreviewContainer,
  type PreviewDocument,
  type PreviewSandbox,
} from "preview-sandbox/sandbox.ts";
import type { WebMcpRegistry, WebMcpRegistryOptions } from "preview-sandbox/webmcp.ts";
import { createRemoteProvider } from "provider-remote/client.ts";
import { connect, type WebSocketFactory } from "provider-remote/websocket-transport.ts";
import { toAsync } from "providers-contract/adapt.ts";
import { providerError } from "providers-contract/errors.ts";
import type { AsyncCapability, AsyncProvider } from "providers-contract/provider.ts";
import type { UnkernelNetOptions } from "provider-unkernel/net-policy.ts";
import type { UnkernelRuntimeModule } from "provider-unkernel/support.ts";
import type {
  UnkernelHostMount,
  UnkernelProvider,
  UnkernelProviderOptions,
} from "provider-unkernel/unkernel-provider.ts";
import { withWasmTools, type WasmTools } from "wasm-tools/toolkit.ts";
import { hasWebAssemblyJspi } from "./capabilities.ts";
import {
  openIsoboxStorage,
  type IsoboxFileSystem,
  type IsoboxStorageKind,
  type IsoboxStorageSpec,
  type OpenedIsoboxStorage,
} from "./storage.ts";

/** Execution tier backing an `isobox` sandbox. */
export type IsoboxRuntimeTier = "wasm-tools" | "unkernel" | "remote";

/** Tier 1 fast in-browser Wasm/JS execution runtime (default). */
export interface IsoboxWasmToolsRuntimeOptions {
  readonly kind: "wasm-tools";
  readonly wasmURL?: string | URL;
  readonly wasmModule?: WebAssembly.Module;
}

/** Optional dynamic loader returning the `provider-unkernel` module interface. */
export type UnkernelProviderLoader = () => Promise<{
  readonly createUnkernelProvider: (
    options?: Readonly<UnkernelProviderOptions>,
  ) => Promise<UnkernelProvider>;
}>;

/** Tier 2 opt-in Unkernel Linux 7.x Dedicated Worker runtime. */
export interface IsoboxUnkernelRuntimeOptions {
  readonly kind: "unkernel";
  readonly cwd?: string;
  readonly memoryMiB?: number;
  readonly worker?: boolean;
  readonly net?: UnkernelNetOptions;
  readonly mounts?: Readonly<Record<string, UnkernelHostMount>>;
  readonly mountStorageAt?: string;
  readonly mountStorageReadOnly?: boolean;
  readonly files?: Readonly<Record<string, Uint8Array | string>>;
  readonly target?: "web" | "node";
  readonly loader?: () => Promise<UnkernelRuntimeModule>;
  readonly providerLoader?: UnkernelProviderLoader;
  readonly maxProcesses?: number;
}

/** Tier 3 host compute runtime backed by `apps/sandbox-agent` over `provider-remote`. */
export interface IsoboxRemoteRuntimeOptions {
  readonly kind: "remote";
  readonly url: string;
  readonly token: string;
  readonly createSocket?: WebSocketFactory;
  readonly handshakeTimeoutMs?: number;
  readonly enableWasmTools?: boolean;
  readonly wasmURL?: string | URL;
  readonly wasmModule?: WebAssembly.Module;
}

/** Declarative execution runtime specification accepted by {@link createIsobox}. */
export type IsoboxRuntimeSpec =
  IsoboxWasmToolsRuntimeOptions | IsoboxUnkernelRuntimeOptions | IsoboxRemoteRuntimeOptions;

/** Network egress policy accepted by {@link createIsobox}. */
export interface IsoboxNetworkPolicy {
  readonly routes?: Readonly<Record<string, string>>;
  readonly allowHosts?: readonly string[];
}

/** Security policy governing capability delegation, network allowlists, secret redaction, and preview isolation. */
export interface IsoboxPolicySpec {
  readonly allowedOperations?: ReadonlySet<PreviewOperation>;
  readonly allowedRoots?: readonly string[];
  readonly allowWriteRoots?: readonly string[];
  readonly allowedCommands?: readonly string[];
  readonly allowedGuestHosts?: readonly string[];
  readonly network?: IsoboxNetworkPolicy;
  readonly redaction?: RedactionConfig;
  readonly toolTimeoutMs?: number;
  readonly onAudit?: (event: BrokerAuditEvent) => void;
}

/** Top-level options configuring {@link createIsobox}. */
export interface IsoboxOptions {
  readonly storage?: IsoboxStorageSpec;
  readonly runtime?: IsoboxRuntimeSpec;
  readonly policy?: IsoboxPolicySpec;
}

/** Options accepted by {@link Isobox.createPreview}. */
export interface IsoboxPreviewOptions {
  readonly html: string;
  readonly container?: HTMLElement | PreviewContainer;
  readonly documentFactory?: () => Document | PreviewDocument;
  readonly title?: string;
  readonly csp?: PreviewCspOptions;
  readonly policy?: Partial<PreviewPolicy>;
  readonly webMcp?: WebMcpRegistry | WebMcpRegistryOptions;
  readonly fs?: AsyncCapability<"fs">;
  readonly exec?: AsyncCapability<"exec">;
  readonly guestFetch?: (request: GuestFetchRequest) => Promise<GuestFetchResponse>;
}

/** Running tiered sandbox instance exposed by {@link createIsobox}. */
export interface Isobox {
  readonly tier: IsoboxRuntimeTier;
  readonly storageKind: IsoboxStorageKind | "remote";
  readonly id: string;
  readonly fs: IsoboxFileSystem;
  readonly exec: AsyncCapability<"exec">;
  readonly process: AsyncCapability<"process">;
  readonly net: AsyncCapability<"net">;
  readonly provider: AsyncProvider;
  readonly tools: WasmTools | undefined;
  readonly vmFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly syncMountHandoff?: (guestMountPath: string, timeoutMs?: number) => Promise<void>;
  readonly createPreview: (options: Readonly<IsoboxPreviewOptions>) => PreviewSandbox;
  readonly close: () => Promise<void>;
}

function withOnChange(fs: Readonly<AsyncCapability<"fs">>): IsoboxFileSystem {
  return {
    ...fs,
    onChange: () => () => undefined,
  };
}

const DEFAULT_WORK_DIR = "/work";
const DEFAULT_ALLOWED_PREVIEW_OPERATIONS: ReadonlySet<PreviewOperation> = new Set([
  "fs.readFile",
  "fs.readdir",
  "fs.stat",
]);

function resolvePreviewPolicy(
  base: Readonly<IsoboxPolicySpec> | undefined,
  override: Readonly<Partial<PreviewPolicy>> | undefined,
): PreviewPolicy {
  const allowedOperations =
    override?.allowedOperations ?? base?.allowedOperations ?? DEFAULT_ALLOWED_PREVIEW_OPERATIONS;
  const allowedRoots = override?.allowedRoots ?? base?.allowedRoots ?? [DEFAULT_WORK_DIR];
  const allowWriteRoots = override?.allowWriteRoots ?? base?.allowWriteRoots;
  const allowedCommands = override?.allowedCommands ?? base?.allowedCommands;
  const allowedGuestHosts = override?.allowedGuestHosts ?? base?.allowedGuestHosts;
  const redaction = override?.redaction ?? base?.redaction;
  const toolTimeoutMs = override?.toolTimeoutMs ?? base?.toolTimeoutMs;
  const onAudit = override?.onAudit ?? base?.onAudit;

  return {
    allowedOperations,
    allowedRoots,
    ...(allowWriteRoots === undefined ? {} : { allowWriteRoots }),
    ...(allowedCommands === undefined ? {} : { allowedCommands }),
    ...(allowedGuestHosts === undefined ? {} : { allowedGuestHosts }),
    ...(redaction === undefined ? {} : { redaction }),
    ...(toolTimeoutMs === undefined ? {} : { toolTimeoutMs }),
    ...(onAudit === undefined ? {} : { onAudit }),
  };
}

function resolveUnkernelNetwork(
  runtime: Readonly<IsoboxUnkernelRuntimeOptions>,
  policy: Readonly<IsoboxPolicySpec> | undefined,
): UnkernelNetOptions | undefined {
  if (runtime.net !== undefined) return runtime.net;
  const netPolicy = policy?.network;
  if (netPolicy === undefined) return undefined;
  if (netPolicy.routes !== undefined || netPolicy.allowHosts !== undefined) {
    return {
      kind: "routes",
      routes: netPolicy.routes ?? {},
      ...(netPolicy.allowHosts === undefined ? {} : { allowHosts: netPolicy.allowHosts }),
    };
  }

  return undefined;
}

function attachPreviewLifecycle(
  basePolicy: Readonly<IsoboxPolicySpec> | undefined,
  previews: Set<PreviewSandbox>,
  deps: Readonly<{
    fs: AsyncCapability<"fs">;
    exec: AsyncCapability<"exec">;
    vmFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  }>,
): (previewOptions: Readonly<IsoboxPreviewOptions>) => PreviewSandbox {
  return (previewOptions) => {
    const defaultGuestFetch =
      deps.vmFetch === undefined
        ? undefined
        : async (request: Readonly<GuestFetchRequest>): Promise<GuestFetchResponse> => {
            const response = await deps.vmFetch?.(request.url, {
              method: request.method,
              ...(request.headers === undefined ? {} : { headers: request.headers }),
              ...(request.body === undefined ? {} : { body: request.body }),
            });
            if (response === undefined) {
              throw providerError("ENOSYS", "vm.fetch");
            }
            const headers: Record<string, string> = {};
            response.headers.forEach((value, name) => {
              headers[name] = value;
            });

            return {
              status: response.status,
              headers,
              bodyText: await response.text(),
            };
          };

    const guestFetch = previewOptions.guestFetch ?? defaultGuestFetch;
    const preview = createPreviewSandbox({
      html: previewOptions.html,
      policy: resolvePreviewPolicy(basePolicy, previewOptions.policy),
      fs: previewOptions.fs ?? deps.fs,
      exec: previewOptions.exec ?? deps.exec,
      ...(previewOptions.container === undefined ? {} : { container: previewOptions.container }),
      ...(previewOptions.documentFactory === undefined
        ? {}
        : { documentFactory: previewOptions.documentFactory }),
      ...(previewOptions.title === undefined ? {} : { title: previewOptions.title }),
      ...(previewOptions.csp === undefined ? {} : { csp: previewOptions.csp }),
      ...(previewOptions.webMcp === undefined ? {} : { webMcp: previewOptions.webMcp }),
      ...(guestFetch === undefined ? {} : { guestFetch }),
    });
    previews.add(preview);

    return preview;
  };
}

function destroyAllPreviews(previews: Set<PreviewSandbox>): void {
  for (const preview of previews) {
    preview.destroy();
  }
  previews.clear();
}

async function createRemoteIsobox(
  runtime: Readonly<IsoboxRemoteRuntimeOptions>,
  policy: Readonly<IsoboxPolicySpec> | undefined,
): Promise<Isobox> {
  const transport = await connect(runtime.url, {
    token: runtime.token,
    ...(runtime.createSocket === undefined ? {} : { createSocket: runtime.createSocket }),
    ...(runtime.handshakeTimeoutMs === undefined
      ? {}
      : { handshakeTimeoutMs: runtime.handshakeTimeoutMs }),
  });
  const provider = createRemoteProvider(transport);
  const wrapped =
    runtime.enableWasmTools === true
      ? withWasmTools(provider, {
          ...(runtime.wasmURL === undefined ? {} : { wasmURL: runtime.wasmURL }),
          ...(runtime.wasmModule === undefined ? {} : { wasmModule: runtime.wasmModule }),
        })
      : undefined;
  const effectiveExec = wrapped?.exec ?? provider.exec;
  const effectiveProvider: AsyncProvider = {
    fs: provider.fs,
    exec: effectiveExec,
    process: provider.process,
    net: provider.net,
  };
  const previews = new Set<PreviewSandbox>();

  const remoteFs = withOnChange(provider.fs);

  return {
    tier: "remote",
    storageKind: "remote",
    id: runtime.url,
    fs: remoteFs,
    exec: effectiveExec,
    process: provider.process,
    net: provider.net,
    provider: effectiveProvider,
    tools: wrapped?.wasmTools,
    createPreview: attachPreviewLifecycle(policy, previews, {
      fs: remoteFs,
      exec: effectiveExec,
    }),
    close: async () => {
      await Promise.resolve();
      destroyAllPreviews(previews);
      transport.close();
    },
  };
}

const UNKERNEL_MODULE_ID = "provider-unkernel/unkernel-provider.ts";

function isUnkernelModule(value: unknown): value is Awaited<ReturnType<UnkernelProviderLoader>> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "createUnkernelProvider") === "function"
  );
}

async function loadUnkernelProviderModule(
  customLoader: UnkernelProviderLoader | undefined,
): Promise<Awaited<ReturnType<UnkernelProviderLoader>>> {
  if (customLoader !== undefined) return customLoader();
  const mod: unknown = await import(/* @vite-ignore */ UNKERNEL_MODULE_ID);
  if (!isUnkernelModule(mod)) {
    throw providerError("ENOSYS", "provider-unkernel module missing createUnkernelProvider");
  }

  return mod;
}

async function createUnkernelIsobox(
  options: Readonly<{
    storage?: IsoboxStorageSpec;
    runtime: IsoboxUnkernelRuntimeOptions;
    policy?: IsoboxPolicySpec;
  }>,
): Promise<Isobox> {
  if (!hasWebAssemblyJspi() && options.runtime.loader === undefined) {
    throw providerError(
      "ENOSYS",
      "Unkernel requires WebAssembly JSPI (Chrome/Edge 137+, Firefox 153+, Safari 27+, or Node 24+)",
    );
  }

  let openedStorage: OpenedIsoboxStorage | undefined;
  if (options.storage !== undefined) {
    openedStorage = await openIsoboxStorage(options.storage);
  }

  let vm: UnkernelProvider;
  try {
    const mod = await loadUnkernelProviderModule(options.runtime.providerLoader);
    const mounts: Record<string, UnkernelHostMount> = {
      ...(options.runtime.mounts ?? {}),
    };
    if (openedStorage !== undefined) {
      const mountPoint = options.runtime.mountStorageAt ?? options.runtime.cwd ?? DEFAULT_WORK_DIR;
      mounts[mountPoint] = {
        fs: openedStorage.fs,
        ...(options.runtime.mountStorageReadOnly === undefined
          ? {}
          : { readOnly: options.runtime.mountStorageReadOnly }),
      };
    }
    const resolvedNet = resolveUnkernelNetwork(options.runtime, options.policy);

    vm = await mod.createUnkernelProvider({
      ...(options.runtime.cwd === undefined ? {} : { cwd: options.runtime.cwd }),
      ...(options.runtime.memoryMiB === undefined ? {} : { memoryMiB: options.runtime.memoryMiB }),
      ...(options.runtime.worker === undefined ? {} : { worker: options.runtime.worker }),
      ...(resolvedNet === undefined ? {} : { net: resolvedNet }),
      ...(Object.keys(mounts).length === 0 ? {} : { mounts }),
      ...(options.runtime.files === undefined ? {} : { files: options.runtime.files }),
      ...(options.runtime.target === undefined ? {} : { target: options.runtime.target }),
      ...(options.runtime.loader === undefined ? {} : { loader: options.runtime.loader }),
      ...(options.runtime.maxProcesses === undefined
        ? {}
        : { maxProcesses: options.runtime.maxProcesses }),
    });
  } catch (error) {
    openedStorage?.close();
    throw error;
  }

  const previews = new Set<PreviewSandbox>();

  const vmFs = withOnChange(vm.fs);

  return {
    tier: "unkernel",
    storageKind: openedStorage?.storageKind ?? "memory",
    id: openedStorage?.id ?? "unkernel",
    fs: vmFs,
    exec: vm.exec,
    process: vm.process,
    net: vm.net,
    provider: vm,
    tools: undefined,
    vmFetch: vm.vmFetch,
    syncMountHandoff: vm.syncMountHandoff,
    createPreview: attachPreviewLifecycle(options.policy, previews, {
      fs: vmFs,
      exec: vm.exec,
      vmFetch: vm.vmFetch,
    }),
    close: async () => {
      destroyAllPreviews(previews);
      await vm.close();
      openedStorage?.close();
    },
  };
}

/**
 * Composes tiered browser storage, Wasm coding tools (`git`, `rg`, `qjs`, `esbuild`), on-demand Unkernel Linux, remote sandbox agents, and policy-brokered previews behind one uniform `providers-contract` facade.
 */
export async function createIsobox(options: Readonly<IsoboxOptions> = {}): Promise<Isobox> {
  const runtime = options.runtime ?? { kind: "wasm-tools" };

  if (runtime.kind === "remote") {
    return createRemoteIsobox(runtime, options.policy);
  }
  if (runtime.kind === "unkernel") {
    return createUnkernelIsobox({
      runtime,
      ...(options.storage === undefined ? {} : { storage: options.storage }),
      ...(options.policy === undefined ? {} : { policy: options.policy }),
    });
  }

  const opened = await openIsoboxStorage(options.storage ?? { kind: "memory" });
  const baseExec =
    opened.syncExec === undefined ? opened.provider.exec : toAsync<"exec">(opened.syncExec);
  const baseProvider: AsyncProvider = {
    fs: opened.fs,
    exec: baseExec,
    process: opened.provider.process,
    net: opened.provider.net,
  };
  const wrapped = withWasmTools(baseProvider, {
    ...(opened.syncFs === undefined ? {} : { syncFs: opened.syncFs }),
    ...(runtime.wasmURL === undefined ? {} : { wasmURL: runtime.wasmURL }),
    ...(runtime.wasmModule === undefined ? {} : { wasmModule: runtime.wasmModule }),
  });
  const provider: AsyncProvider = {
    fs: opened.fs,
    exec: wrapped.exec,
    process: opened.provider.process,
    net: opened.provider.net,
  };
  const previews = new Set<PreviewSandbox>();

  return {
    tier: "wasm-tools",
    storageKind: opened.storageKind,
    id: opened.id,
    fs: opened.fs,
    exec: wrapped.exec,
    process: opened.provider.process,
    net: opened.provider.net,
    provider,
    tools: wrapped.wasmTools,
    createPreview: attachPreviewLifecycle(options.policy, previews, {
      fs: opened.fs,
      exec: wrapped.exec,
    }),
    close: async () => {
      await Promise.resolve();
      destroyAllPreviews(previews);
      opened.close();
    },
  };
}
