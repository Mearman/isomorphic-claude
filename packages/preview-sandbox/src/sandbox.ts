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

/** Minimal structural `HTMLIFrameElement` interface required by {@link createPreviewSandbox}. */
export interface PreviewIframe {
  srcdoc: string;
  readonly contentWindow: object | null;
  readonly setAttribute: (name: string, value: string) => void;
  readonly getAttribute: (name: string) => string | null;
  readonly addEventListener: (type: "load", listener: () => void) => void;
  readonly remove: () => void;
}

/** Minimal structural DOM container accepting a {@link PreviewIframe}. */
export interface PreviewContainer {
  readonly append: (node: PreviewIframe) => void;
}

/** Minimal structural `Document` interface creating preview `<iframe>` elements. */
export interface PreviewDocument {
  readonly createElement: (tagName: "iframe") => PreviewIframe;
}

/** Options for creating a sandboxed preview via {@link createPreviewSandbox}. */
export interface PreviewSandboxOptions {
  readonly html: string;
  readonly container?: HTMLElement | PreviewContainer;
  readonly documentFactory?: () => Document | PreviewDocument;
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
  readonly iframe: PreviewIframe;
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

  const iframe: PreviewIframe =
    "body" in doc ? doc.createElement("iframe") : doc.createElement("iframe");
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
    const postMessage: unknown = Reflect.get(targetWindow, "postMessage");
    if (typeof postMessage !== "function") return false;
    portTransferred = true;
    Reflect.apply(postMessage, targetWindow, [
      { type: PREVIEW_INIT_MESSAGE_TYPE },
      "*",
      [channel.port2],
    ]);

    return true;
  };

  iframe.addEventListener("load", () => {
    dispatchInitPort();
  });

  if (options.container !== undefined) {
    const append: unknown = Reflect.get(options.container, "append");
    if (typeof append === "function") {
      Reflect.apply(append, options.container, [iframe]);
    }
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
