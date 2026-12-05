/**
 * Hardened Content Security Policy and opaque `<iframe sandbox="allow-scripts">` HTML document builders.
 */

/** Sandbox attribute tokens enforced for all preview iframes (never includes `allow-same-origin`). */
export const PREVIEW_SANDBOX_ATTRIBUTE = "allow-scripts";

/** Init message tag used when the host transfers `port2` of a `MessageChannel` to the iframe. */
export const PREVIEW_INIT_MESSAGE_TYPE = "preview-sandbox:init";

/** Options configuring the CSP injected into an opaque preview document. */
export interface PreviewCspOptions {
  readonly allowExternalImages?: boolean;
  readonly allowBlobWorkers?: boolean;
  readonly additionalDirectives?: Readonly<Record<string, string>>;
}

/** Strict default CSP blocking all network egress (`connect-src 'none'`), forms, objects, and base-uri hijacking. */
export function buildPreviewCsp(options: Readonly<PreviewCspOptions> = {}): string {
  const directives = new Map<string, string>([
    ["default-src", "'none'"],
    ["script-src", "'unsafe-inline'"],
    ["style-src", "'unsafe-inline'"],
    ["img-src", options.allowExternalImages === true ? "data: blob: https:" : "data: blob:"],
    ["font-src", "data:"],
    ["connect-src", "'none'"],
    ["form-action", "'none'"],
    ["base-uri", "'none'"],
    ["object-src", "'none'"],
    ["frame-src", "'none'"],
    ...(options.allowBlobWorkers === true ? ([["worker-src", "blob:"]] as const) : []),
  ]);

  if (options.additionalDirectives !== undefined) {
    for (const [key, value] of Object.entries(options.additionalDirectives)) {
      // Never allow relaxing connect-src away from explicit containment.
      if (key.toLowerCase() === "connect-src") continue;
      directives.set(key.toLowerCase(), value);
    }
  }

  return [...directives.entries()].map(([name, val]) => `${name} ${val}`).join("; ");
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeInlineScript(scriptBody: string): string {
  return scriptBody.replaceAll("</script", "<\\/script");
}

/**
 * Generates the in-iframe client bridge exposing `window.__previewBridge` (`fs`, `exec`, `guestFetch`, `modelContext`) backed exclusively by the transferred `MessagePort`.
 */
export function buildIframeBootstrapScript(): string {
  return `(function(){
  if (window.__previewBridge) return;
  let brokerPort = null;
  let nextId = 1;
  const pending = new Map();
  const toolHandlers = new Map();
  const readyQueue = [];

  function flushQueue() {
    if (!brokerPort) return;
    while (readyQueue.length > 0) {
      brokerPort.postMessage(readyQueue.shift());
    }
  }

  function invokeHost(op, payload) {
    return new Promise((resolve, reject) => {
      const id = String(nextId++);
      pending.set(id, { resolve, reject });
      const envelope = { kind: "request", id: id, op: op, payload: payload };
      if (brokerPort) {
        brokerPort.postMessage(envelope);
      } else {
        readyQueue.push(envelope);
      }
    });
  }

  function onPortMessage(event) {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "response" && typeof msg.id === "string") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || "preview broker denied operation"));
      return;
    }
    if (msg.kind === "invoke-tool" && typeof msg.id === "string") {
      const fn = toolHandlers.get(msg.name);
      Promise.resolve()
        .then(function () {
          if (typeof fn !== "function") throw new Error("unknown preview tool: " + String(msg.name));
          return fn(msg.args || {});
        })
        .then(
          function (result) {
            if (brokerPort) brokerPort.postMessage({ kind: "tool-result", id: msg.id, ok: true, result: result });
          },
          function (err) {
            const text = err && typeof err.message === "string" ? err.message : String(err);
            if (brokerPort) brokerPort.postMessage({ kind: "tool-result", id: msg.id, ok: false, error: text });
          }
        );
    }
  }

  window.addEventListener("message", function onInit(event) {
    if (!event.data || event.data.type !== ${JSON.stringify(PREVIEW_INIT_MESSAGE_TYPE)}) return;
    if (brokerPort || !event.ports || !event.ports[0]) return;
    brokerPort = event.ports[0];
    brokerPort.onmessage = onPortMessage;
    if (typeof brokerPort.start === "function") brokerPort.start();
    window.removeEventListener("message", onInit);
    flushQueue();
  });

  const modelContextFallback = {
    registerTool: function (tool) {
      if (!tool || typeof tool.name !== "string") return Promise.reject(new Error("invalid tool"));
      if (typeof tool.execute === "function") toolHandlers.set(tool.name, tool.execute);
      return invokeHost("tools.register", {
        name: tool.name,
        description: String(tool.description || ""),
        inputSchema: tool.inputSchema || { type: "object" },
        annotations: tool.annotations || {}
      });
    },
    unregisterTool: function (name) {
      toolHandlers.delete(name);
      return invokeHost("tools.unregister", { name: String(name) });
    }
  };

  window.__previewBridge = {
    request: invokeHost,
    fs: {
      readFile: function (path) { return invokeHost("fs.readFile", { path: path }); },
      readdir: function (path) { return invokeHost("fs.readdir", { path: path }); },
      stat: function (path) { return invokeHost("fs.stat", { path: path }); },
      writeFile: function (path, content) { return invokeHost("fs.writeFile", { path: path, content: content }); }
    },
    exec: {
      run: function (file, args, cwd) { return invokeHost("exec.run", { file: file, args: args || [], cwd: cwd }); }
    },
    guestFetch: function (url, init) {
      return invokeHost("vm.fetch", { url: url, init: init || {} });
    },
    modelContext: modelContextFallback
  };
})();`;
}

/** Options for {@link buildPreviewSrcdoc}. */
export interface PreviewDocumentOptions {
  readonly html: string;
  readonly title?: string;
  readonly csp?: PreviewCspOptions;
  readonly injectBridge?: boolean;
}

/**
 * Wraps arbitrary agent-generated or guest-served HTML inside a CSP-locked document suitable for `<iframe sandbox="allow-scripts" srcdoc="...">`.
 */
export function buildPreviewSrcdoc(options: Readonly<PreviewDocumentOptions>): string {
  const cspHeader = escapeHtmlAttribute(buildPreviewCsp(options.csp));
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${cspHeader}">`;
  const bridgeTag =
    options.injectBridge === false
      ? ""
      : `<script>${escapeInlineScript(buildIframeBootstrapScript())}</script>`;
  const titleTag =
    options.title === undefined ? "" : `<title>${escapeHtmlAttribute(options.title)}</title>`;
  const injectedHead = `${cspMeta}${titleTag}${bridgeTag}`;

  if (/<head[^>]*>/iu.test(options.html)) {
    return options.html.replace(/<head[^>]*>/iu, (match) => `${match}${injectedHead}`);
  }
  if (/<html[^>]*>/iu.test(options.html)) {
    return options.html.replace(/<html[^>]*>/iu, (match) => `${match}<head>${injectedHead}</head>`);
  }

  return `<!doctype html><html><head><meta charset="utf-8">${injectedHead}</head><body>${options.html}</body></html>`;
}
