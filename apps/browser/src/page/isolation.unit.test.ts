// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_HEADER, RELAY_MODE_REMOTE } from "claude-runtime/host/relay.ts";
import {
  clearBunfsInWorker,
  detectRelay,
  detectRelayCapabilities,
  ensureChunkServiceWorker,
  ensureCrossOriginIsolation,
  registerBunfsWithWorker,
} from "./isolation.ts";

/** Sets a read-only window property for a test. */
function setWindowProp(name: "crossOriginIsolated" | "isSecureContext", value: boolean): void {
  Object.defineProperty(window, name, { configurable: true, value });
}

/** Installs a mock `navigator.serviceWorker` container for a test. */
function setServiceWorker(container: Partial<ServiceWorkerContainer> | undefined): void {
  if (container === undefined) {
    Reflect.deleteProperty(navigator, "serviceWorker");

    return;
  }
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
}

beforeEach(() => {
  window.sessionStorage.clear();
  setWindowProp("crossOriginIsolated", false);
  setWindowProp("isSecureContext", true);
  setServiceWorker(undefined);
});

afterEach(() => {
  window.sessionStorage.clear();
  setServiceWorker(undefined);
  vi.restoreAllMocks();
});

describe("ensureCrossOriginIsolation", () => {
  it("does nothing and clears any previous reload marker when already isolated", async () => {
    window.sessionStorage.setItem("isomorphic-claude:coi-reload", window.location.href);
    setWindowProp("crossOriginIsolated", true);
    const register = vi.fn<ServiceWorkerContainer["register"]>();
    setServiceWorker({ controller: null, register });
    const reload = vi.fn<() => void>();

    expect(await ensureCrossOriginIsolation({ base: "/isomorphic-claude/", reload })).toBe(false);
    expect(register).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem("isomorphic-claude:coi-reload")).toBeNull();
  });

  it("registers the service worker under the configured base path and reloads once when not isolated", async () => {
    const worker = { state: "activated" } as ServiceWorker;
    const register = vi
      .fn<ServiceWorkerContainer["register"]>()
      .mockResolvedValue({ active: worker } as ServiceWorkerRegistration);
    setServiceWorker({ controller: null, register });
    const reload = vi.fn<() => void>();

    expect(await ensureCrossOriginIsolation({ base: "/isomorphic-claude/", reload })).toBe(true);
    expect(register).toHaveBeenCalledWith("/isomorphic-claude/coi-serviceworker.js", {
      scope: "/isomorphic-claude/",
    });
    expect(reload).toHaveBeenCalledTimes(1);

    // A second call for the same URL before isolation activates does not trigger a reload loop.
    expect(await ensureCrossOriginIsolation({ base: "/isomorphic-claude/", reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("waits for an installing worker to activate before reloading", async () => {
    const listeners = new Set<() => void>();
    let workerState: ServiceWorkerState = "installing";
    const installing = {
      get state(): ServiceWorkerState {
        return workerState;
      },
      addEventListener: (_type: string, listener: () => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: () => void) => {
        listeners.delete(listener);
      },
    } as unknown as ServiceWorker;
    const register = vi
      .fn<ServiceWorkerContainer["register"]>()
      .mockResolvedValue({ active: null, installing, waiting: null } as ServiceWorkerRegistration);
    setServiceWorker({ controller: null, register });
    const reload = vi.fn<() => void>();

    const pending = ensureCrossOriginIsolation({ base: "/", reload });
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();

    workerState = "activated";
    for (const listener of listeners) listener();

    expect(await pending).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload when a controller is already present or the context is insecure", async () => {
    const register = vi.fn<ServiceWorkerContainer["register"]>();
    const reload = vi.fn<() => void>();

    setServiceWorker({ controller: {} as ServiceWorker, register });
    expect(await ensureCrossOriginIsolation({ base: "/", reload })).toBe(false);

    setWindowProp("isSecureContext", false);
    setServiceWorker({ controller: null, register });
    expect(await ensureCrossOriginIsolation({ base: "/", reload })).toBe(false);
    expect(register).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("ensureChunkServiceWorker", () => {
  it("activates the service worker without reloading when already isolated", async () => {
    setWindowProp("crossOriginIsolated", true);
    const worker = { state: "activated" } as ServiceWorker;
    const register = vi
      .fn<ServiceWorkerContainer["register"]>()
      .mockResolvedValue({ active: worker } as ServiceWorkerRegistration);
    setServiceWorker({ controller: worker, register });

    const activated = await ensureChunkServiceWorker({ base: "/isomorphic-claude/" });
    expect(activated).toBe(worker);
    expect(register).toHaveBeenCalledWith("/isomorphic-claude/coi-serviceworker.js", {
      scope: "/isomorphic-claude/",
    });
  });

  it("returns null in insecure contexts or when service workers are unavailable", async () => {
    setWindowProp("isSecureContext", false);
    expect(await ensureChunkServiceWorker({ base: "/" })).toBeNull();
  });
});

describe("registerBunfsWithWorker", () => {
  it("resolves when the worker answers ok over the message channel", async () => {
    const worker = {
      postMessage: (_message: unknown, transfer: readonly Transferable[]) => {
        const port = transfer[0] as MessagePort;
        queueMicrotask(() => {
          port.postMessage({ ok: true });
        });
      },
    } as unknown as ServiceWorker;

    await expect(registerBunfsWithWorker(worker, { key: "k1" })).resolves.toBeUndefined();
  });

  it("rejects with the worker error when mounting fails", async () => {
    const worker = {
      postMessage: (_message: unknown, transfer: readonly Transferable[]) => {
        const port = transfer[0] as MessagePort;
        queueMicrotask(() => {
          port.postMessage({ ok: false, error: "missing bin" });
        });
      },
    } as unknown as ServiceWorker;

    await expect(registerBunfsWithWorker(worker, { key: "missing" })).rejects.toThrow(
      "missing bin",
    );
  });
});

describe("clearBunfsInWorker", () => {
  it("resolves immediately when service workers are unavailable or inactive", async () => {
    await expect(clearBunfsInWorker()).resolves.toBeUndefined();

    setServiceWorker({ controller: null });
    await expect(clearBunfsInWorker()).resolves.toBeUndefined();
  });

  it("posts clear-bunfs to the active controller and resolves on ok", async () => {
    const posted: unknown[] = [];
    const worker = {
      postMessage: (message: unknown, transfer: readonly Transferable[]) => {
        posted.push(message);
        const port = transfer[0] as MessagePort;
        queueMicrotask(() => {
          port.postMessage({ ok: true });
        });
      },
    } as unknown as ServiceWorker;
    setServiceWorker({ controller: worker });

    await expect(clearBunfsInWorker()).resolves.toBeUndefined();
    expect(posted).toEqual([{ type: "clear-bunfs" }]);
  });

  it("falls back to registration.active and rejects when the worker refuses", async () => {
    const active = {
      postMessage: (_message: unknown, transfer: readonly Transferable[]) => {
        const port = transfer[0] as MessagePort;
        queueMicrotask(() => {
          port.postMessage({ ok: false, error: "busy" });
        });
      },
    } as unknown as ServiceWorker;
    setServiceWorker({
      controller: null,
      getRegistration: async () => Promise.resolve({ active } as ServiceWorkerRegistration),
    });

    await expect(clearBunfsInWorker()).rejects.toThrow("busy");
  });
});

describe("detectRelay", () => {
  it("returns true when HEAD to the base URL carries x-claude-relay: 1", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200, headers: { [RELAY_HEADER]: "1" } }));

    expect(await detectRelay({ base: "/isomorphic-claude/", fetcher })).toBe(true);
    expect(
      await detectRelay({
        base: "/isomorphic-claude/",
        fetcher: async () =>
          Promise.resolve(
            new Response(null, { status: 200, headers: { [RELAY_HEADER]: RELAY_MODE_REMOTE } }),
          ),
      }),
    ).toBe(true);
  });

  it("distinguishes local full-relay mode from remote Anthropic-only mode", async () => {
    expect(
      await detectRelayCapabilities({
        base: "/",
        fetcher: async () =>
          Promise.resolve(new Response(null, { status: 200, headers: { [RELAY_HEADER]: "1" } })),
      }),
    ).toEqual({ hasRelay: true, hasGateway: true });

    expect(
      await detectRelayCapabilities({
        base: "/",
        fetcher: async () =>
          Promise.resolve(
            new Response(null, { status: 200, headers: { [RELAY_HEADER]: RELAY_MODE_REMOTE } }),
          ),
      }),
    ).toEqual({ hasRelay: true, hasGateway: false });

    expect(
      await detectRelayCapabilities({
        base: "/",
        fetcher: async () => Promise.resolve(new Response(null, { status: 200 })),
      }),
    ).toEqual({ hasRelay: false, hasGateway: false });
  });

  it("returns false when the header is absent or the probe throws", async () => {
    expect(
      await detectRelay({
        base: "/isomorphic-claude/",
        fetcher: async () => Promise.resolve(new Response(null, { status: 200 })),
      }),
    ).toBe(false);
    expect(
      await detectRelay({
        base: "/",
        fetcher: async () => Promise.reject(new TypeError("offline")),
      }),
    ).toBe(false);
  });
});
