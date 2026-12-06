// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import type { TerminalInput } from "claude-runtime/host/protocol.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTerminalLink, TERMINAL_SIZE } from "../terminal-link.ts";
import { renderWithMantine } from "../testing/render.tsx";
import { TerminalView } from "./TerminalView.tsx";

interface RecordedResize {
  readonly cols: number;
  readonly rows: number;
}

interface MockTerminalRecord {
  readonly resizeCalls: RecordedResize[];
  readonly isDisposed: () => boolean;
}

const terminalState = vi.hoisted(() => ({
  constructorOptions: [] as { readonly cols?: number; readonly rows?: number }[],
  instances: [] as MockTerminalRecord[],
}));

vi.mock("@xterm/xterm", () => {
  const CELL_WIDTH = 8;
  const CELL_HEIGHT = 18;
  const DEFAULT_COLS = 100;
  const DEFAULT_ROWS = 30;

  class MockTerminal {
    public cols: number;

    public rows: number;

    public readonly resizeCalls: RecordedResize[] = [];

    private disposed = false;

    public constructor(options: { readonly cols?: number; readonly rows?: number } = {}) {
      terminalState.constructorOptions.push(options);
      this.cols = options.cols ?? DEFAULT_COLS;
      this.rows = options.rows ?? DEFAULT_ROWS;
      terminalState.instances.push({
        resizeCalls: this.resizeCalls,
        isDisposed: () => this.disposed,
      });
    }

    public open(parent: HTMLElement): void {
      const screen = document.createElement("div");
      screen.className = "xterm-screen";
      Object.defineProperty(screen, "clientWidth", {
        configurable: true,
        get: () => this.cols * CELL_WIDTH,
      });
      Object.defineProperty(screen, "clientHeight", {
        configurable: true,
        get: () => this.rows * CELL_HEIGHT,
      });
      parent.appendChild(screen);
    }

    public resize(cols: number, rows: number): void {
      this.cols = cols;
      this.rows = rows;
      this.resizeCalls.push({ cols, rows });
    }

    public write(): void {
      return undefined;
    }

    public focus(): void {
      return undefined;
    }

    public dispose(): void {
      this.disposed = true;
    }

    public onData(): { dispose: () => void } {
      return { dispose: () => undefined };
    }

    public registerLinkProvider(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
  }

  return { Terminal: MockTerminal };
});

const observerState: {
  callback: ResizeObserverCallback | null;
  observed: Element[];
  disconnected: boolean;
} = {
  callback: null,
  observed: [],
  disconnected: false,
};

class MockResizeObserver implements ResizeObserver {
  public constructor(callback: ResizeObserverCallback) {
    observerState.callback = callback;
    observerState.observed = [];
    observerState.disconnected = false;
  }

  public observe(target: Element): void {
    observerState.observed.push(target);
  }

  public unobserve(): void {
    return undefined;
  }

  public disconnect(): void {
    observerState.disconnected = true;
  }
}

const originalResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  terminalState.constructorOptions = [];
  terminalState.instances = [];
  observerState.callback = null;
  observerState.observed = [];
  observerState.disconnected = false;
  globalThis.ResizeObserver = MockResizeObserver;
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = originalResizeObserver;
});

function triggerResize(width: number, height: number): void {
  const target = observerState.observed[0];
  if (target === undefined || observerState.callback === null) {
    throw new Error("ResizeObserver was not attached");
  }
  const entry: ResizeObserverEntry = {
    target,
    contentRect: {
      width,
      height,
      top: 0,
      left: 0,
      bottom: height,
      right: width,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    },
    borderBoxSize: [],
    contentBoxSize: [],
    devicePixelContentBoxSize: [],
  };
  observerState.callback([entry], {
    observe: () => undefined,
    unobserve: () => undefined,
    disconnect: () => undefined,
  });
}

describe("TerminalView", () => {
  it("mounts with TERMINAL_SIZE and forwards ResizeObserver dimensions when changed", () => {
    const link = createTerminalLink();
    const sent: TerminalInput[] = [];
    link.input.listen((message) => {
      sent.push(message);
    });

    const view = renderWithMantine(<TerminalView link={link} />);
    expect(terminalState.constructorOptions[0]).toMatchObject({
      cols: TERMINAL_SIZE.cols,
      rows: TERMINAL_SIZE.rows,
    });
    const instance = terminalState.instances[0];
    if (instance === undefined) throw new Error("missing terminal instance");
    expect(observerState.observed).toHaveLength(1);

    // Zero container size is ignored.
    triggerResize(0, 0);
    expect(instance.resizeCalls).toEqual([]);
    expect(sent).toEqual([]);

    // 960 / 8 = 120 cols, 720 / 18 = 40 rows.
    triggerResize(960, 720);
    expect(instance.resizeCalls).toEqual([{ cols: 120, rows: 40 }]);
    expect(sent).toEqual([{ type: "resize", cols: 120, rows: 40 }]);

    // Same dimensions do not re-emit resize.
    triggerResize(960, 720);
    expect(instance.resizeCalls).toHaveLength(1);
    expect(sent).toHaveLength(1);

    // Small container preserves TERMINAL_SIZE (100x30) as minimum so TUI dialogs never wrap mid-word or clip off the top.
    triggerResize(160, 90);
    expect(instance.resizeCalls).toEqual([
      { cols: 120, rows: 40 },
      { cols: TERMINAL_SIZE.cols, rows: TERMINAL_SIZE.rows },
    ]);
    expect(sent).toEqual([
      { type: "resize", cols: 120, rows: 40 },
      { type: "resize", cols: TERMINAL_SIZE.cols, rows: TERMINAL_SIZE.rows },
    ]);

    view.unmount();
    expect(observerState.disconnected).toBe(true);
    expect(instance.isDisposed()).toBe(true);
  });
});
