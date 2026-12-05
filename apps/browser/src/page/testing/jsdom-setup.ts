/** Browser DOM APIs that Mantine hooks read when a unit test opts into `@vitest-environment jsdom`. */
if (typeof window !== "undefined") {
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: (query: string): Omit<MediaQueryList, "addListener" | "removeListener"> => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
  }

  if (typeof globalThis.ResizeObserver === "undefined") {
    class ResizeObserverShim implements ResizeObserver {
      public observe(): void {
        return undefined;
      }

      public unobserve(): void {
        return undefined;
      }

      public disconnect(): void {
        return undefined;
      }
    }
    globalThis.ResizeObserver = ResizeObserverShim;
  }

  if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      writable: true,
      configurable: true,
      value: () => undefined,
    });
  }

  if (typeof document !== "undefined" && typeof document.fonts === "undefined") {
    Object.defineProperty(document, "fonts", {
      writable: true,
      configurable: true,
      value: {
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
  }
}
