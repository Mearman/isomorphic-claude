/**
 * Mounts isolated `<iframe sandbox="allow-scripts">` previews and delivers a revocable `MessageChannel` capability port bound to a {@link PolicyBroker}.
 */
import type { AsyncCapability } from "providers-contract/provider.ts";
import {
  buildPreviewSrcdoc,
  PREVIEW_INIT_MESSAGE_TYPE,
  PREVIEW_SANDBOX_ATTRIBUTE,
  type PreviewCspOptions,
} from "./csp.ts";
import {
  createPolicyBroker,
  type GuestFetchRequest,
  type GuestFetchResponse,
  type PolicyBroker,
  type PreviewPolicy,
} from "./policy-broker.ts";
import { createWebMcpRegistry, type WebMcpRegistry, type WebMcpRegistryOptions } from "./webmcp.ts";

/** Options for creating a sandboxed preview via {@link createPreviewSandbox}. */
export interface PreviewSandboxOptions {
  readonly html: string;
  readonly container?: HTMLElement;
  readonly documentFactory?: () => Document;
  readonly title?: string;
  readonly csp?: PreviewCspOptions;
  readonly policy: PreviewPolicy;
  readonly fs?: AsyncCapability<"fs">;
  readonly exec?: AsyncCapability<"exec">;
  readonly guestFetch?: (request: GuestFetchRequest) => Promise<GuestFetchResponse>;
  readonly webMcp?: WebMcpRegistry | WebMcpRegistryOptions;
}

/** Running sandboxed preview handle exposing DOM frame, `MessageChannel` control, WebMCP registry, and instant revocation. */
export interface PreviewSandbox {
  readonly iframe: HTMLIFrameElement;
  readonly srcdoc: string;
  readonly broker: PolicyBroker;
  readonly clientPort: MessagePort;
  readonly webMcp: WebMcpRegistry;
  readonly isRevoked: () => boolean;
  readonly dispatchInitPort: () => boolean;
  readonly revoke: () => void;
  readonly destroy: () => void;
}

function isWebMcpRegistry(
  value: WebMcpRegistry | WebMcpRegistryOptions | undefined,
): value is WebMcpRegistry {
  return value !== undefined && "register" in value && "list" in value;
}

/**
 * Renders HTML inside an opaque `<iframe sandbox="allow-scripts">` (`origin: null`, `connect-src 'none'`), binds a host {@link PolicyBroker} to `port1`, and transfers `port2` via `postMessage` on load.
 */
export function createPreviewSandbox(options: Readonly<PreviewSandboxOptions>): PreviewSandbox {
  const doc = options.documentFactory?.() ?? globalThis.document;
  const srcdoc = buildPreviewSrcdoc({
    html: options.html,
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.csp === undefined ? {} : { csp: options.csp }),
  });

  const iframe = doc.createElement("iframe");
  iframe.setAttribute("sandbox", PREVIEW_SANDBOX_ATTRIBUTE);
  iframe.setAttribute("referrerpolicy", "no-referrer");
  if (options.title !== undefined) {
    iframe.setAttribute("title", options.title);
  }
  iframe.srcdoc = srcdoc;

  const webMcp = isWebMcpRegistry(options.webMcp)
    ? options.webMcp
    : createWebMcpRegistry(options.webMcp);

  const channel = new MessageChannel();
  const broker = createPolicyBroker({
    port: channel.port1,
    policy: options.policy,
    webMcp,
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.exec === undefined ? {} : { exec: options.exec }),
    ...(options.guestFetch === undefined ? {} : { guestFetch: options.guestFetch }),
  });

  let portTransferred = false;
  const dispatchInitPort = (): boolean => {
    if (portTransferred || broker.isRevoked()) return false;
    const targetWindow = iframe.contentWindow;
    if (targetWindow === null) return false;
    portTransferred = true;
    targetWindow.postMessage({ type: PREVIEW_INIT_MESSAGE_TYPE }, "*", [channel.port2]);

    return true;
  };

  iframe.addEventListener("load", () => {
    dispatchInitPort();
  });

  if (options.container !== undefined) {
    options.container.append(iframe);
  }

  const revoke = (): void => {
    broker.revoke();
    channel.port2.close();
  };

  const destroy = (): void => {
    revoke();
    iframe.remove();
  };

  return {
    iframe,
    srcdoc,
    broker,
    clientPort: channel.port2,
    webMcp,
    isRevoked: () => broker.isRevoked(),
    dispatchInitPort,
    revoke,
    destroy,
  };
}
