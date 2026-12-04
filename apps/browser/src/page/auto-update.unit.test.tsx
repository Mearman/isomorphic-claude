// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildKeyOf, type AppVersionInfo } from "./app-version.ts";
import {
  applyAppUpdate,
  createUpdateChecker,
  UPDATE_RELOAD_MARKER,
  useAutoUpdate,
} from "./auto-update.ts";

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

const CURRENT: AppVersionInfo = {
  version: "v1.0.0",
  tag: "v1.0.0",
  releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
  releasedAt: "2026-12-04T10:00:00Z",
  commit: "7c543c9",
  builtAt: "2026-12-04T10:01:00Z",
};

const NEXT: AppVersionInfo = {
  version: "v1.1.0",
  tag: "v1.1.0",
  releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.1.0",
  releasedAt: "2026-12-04T11:30:00Z",
  commit: "4e25d2b",
  builtAt: "2026-12-04T11:31:00Z",
};

describe("createUpdateChecker", () => {
  it("returns null when the remote build matches the running build", async () => {
    const fetcher = vi.fn(async () => Promise.resolve(Response.json(CURRENT)));
    const check = createUpdateChecker({
      current: CURRENT,
      base: "/isomorphic-claude/",
      fetcher,
      now: () => 42,
    });

    await expect(check()).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledWith("/isomorphic-claude/app-version.json?t=42", {
      cache: "no-store",
    });
  });

  it("returns remote metadata when a newer build is deployed", async () => {
    const fetcher = vi.fn(async () => Promise.resolve(Response.json(NEXT)));
    const check = createUpdateChecker({
      current: CURRENT,
      base: "/",
      fetcher,
      now: () => 99,
    });

    await expect(check()).resolves.toEqual(NEXT);
    expect(fetcher).toHaveBeenCalledWith("/app-version.json?t=99", { cache: "no-store" });
  });

  it("returns null on HTTP errors, malformed payloads, or network failures", async () => {
    const notFound = createUpdateChecker({
      current: CURRENT,
      base: "/",
      fetcher: async () => Promise.resolve(new Response("missing", { status: 404 })),
    });
    const invalidJson = createUpdateChecker({
      current: CURRENT,
      base: "/",
      fetcher: async () => Promise.resolve(Response.json({ version: "" })),
    });
    const networkFail = createUpdateChecker({
      current: CURRENT,
      base: "/",
      fetcher: async () => Promise.reject(new Error("offline")),
    });

    await expect(notFound()).resolves.toBeNull();
    await expect(invalidJson()).resolves.toBeNull();
    await expect(networkFail()).resolves.toBeNull();
  });
});

describe("applyAppUpdate", () => {
  it("records the target build marker, asks any service worker to update, and reloads", async () => {
    const update = vi.fn(async () => Promise.resolve());
    const getRegistration = vi.fn(async () => Promise.resolve({ update }));
    const reload = vi.fn(() => undefined);
    const targetKey = buildKeyOf(NEXT);

    await applyAppUpdate({
      base: "/isomorphic-claude/",
      targetKey,
      reload,
      serviceWorker: { getRegistration },
    });

    expect(window.sessionStorage.getItem(UPDATE_RELOAD_MARKER)).toBe(targetKey);
    expect(getRegistration).toHaveBeenCalledWith("/isomorphic-claude/");
    expect(update).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("still reloads within the timeout when service worker update hangs", async () => {
    const getRegistration = vi.fn(async () => new Promise<undefined>(() => undefined));
    const reload = vi.fn(() => undefined);

    await applyAppUpdate({
      base: "/",
      reload,
      serviceWorker: { getRegistration },
      swTimeoutMs: 10,
    });

    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("useAutoUpdate", () => {
  it("automatically applies an update once when the tab is clean and idle", async () => {
    const check = vi.fn(async () => Promise.resolve(NEXT));
    const apply = vi.fn(() => undefined);

    const { result } = renderHook(() =>
      useAutoUpdate({
        current: CURRENT,
        check,
        safeToAutoReload: true,
        apply,
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current).toEqual(NEXT);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(NEXT);
  });

  it("does not auto-reload again when sessionStorage already marks the target build", async () => {
    window.sessionStorage.setItem(UPDATE_RELOAD_MARKER, buildKeyOf(NEXT));
    const check = vi.fn(async () => Promise.resolve(NEXT));
    const apply = vi.fn(() => undefined);

    const { result } = renderHook(() =>
      useAutoUpdate({
        current: CURRENT,
        check,
        safeToAutoReload: true,
        apply,
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current).toEqual(NEXT);
    expect(apply).not.toHaveBeenCalled();
  });

  it("holds auto-reload while work is in progress, then applies once the tab becomes clean", async () => {
    const check = vi.fn(async () => Promise.resolve(NEXT));
    const apply = vi.fn(() => undefined);

    const { result, rerender } = renderHook(
      ({ safe }: { safe: boolean }) =>
        useAutoUpdate({
          current: CURRENT,
          check,
          safeToAutoReload: safe,
          apply,
        }),
      { initialProps: { safe: false } },
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current).toEqual(NEXT);
    expect(apply).not.toHaveBeenCalled();

    rerender({ safe: true });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(NEXT);
  });

  it("re-checks on visibilitychange, online, and vite:preloadError", async () => {
    let clock = 1000;
    const check = vi
      .fn<() => Promise<AppVersionInfo | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(NEXT);
    const apply = vi.fn(() => undefined);

    const { result } = renderHook(() =>
      useAutoUpdate({
        current: CURRENT,
        check,
        safeToAutoReload: false,
        apply,
        throttleMs: 100,
        now: () => clock,
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(check).toHaveBeenCalledTimes(1);

    // Within throttle window: visibilitychange does not re-check yet.
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(check).toHaveBeenCalledTimes(1);

    // Past throttle window: online triggers a second check.
    clock = 1500;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    expect(check).toHaveBeenCalledTimes(2);
    expect(result.current).toBeNull();

    // Unthrottled preload error triggers immediately regardless of throttle.
    await act(async () => {
      window.dispatchEvent(new Event("vite:preloadError"));
      await Promise.resolve();
    });
    expect(check).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual(NEXT);
  });
});
