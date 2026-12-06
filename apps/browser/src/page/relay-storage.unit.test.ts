// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readStoredRelayUrl, RELAY_URL_STORAGE_KEY, writeStoredRelayUrl } from "./relay-storage.ts";

describe("relay-storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("reads an empty string initially and round-trips a stored relay URL", () => {
    expect(readStoredRelayUrl()).toBe("");

    writeStoredRelayUrl("http://127.0.0.1:4173");
    expect(window.localStorage.getItem(RELAY_URL_STORAGE_KEY)).toBe("http://127.0.0.1:4173");
    expect(readStoredRelayUrl()).toBe("http://127.0.0.1:4173");
  });

  it("removes the key when cleared with an empty string", () => {
    writeStoredRelayUrl("https://relay.example.com");
    writeStoredRelayUrl("");

    expect(window.localStorage.getItem(RELAY_URL_STORAGE_KEY)).toBeNull();
    expect(readStoredRelayUrl()).toBe("");
  });

  it("returns empty string and does not throw when localStorage access throws", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("storage blocked");
      },
    });
    try {
      expect(readStoredRelayUrl()).toBe("");
      expect(() => {
        writeStoredRelayUrl("https://relay.example.com");
      }).not.toThrow();
    } finally {
      if (original !== undefined) {
        Object.defineProperty(globalThis, "localStorage", original);
      }
    }
  });
});
