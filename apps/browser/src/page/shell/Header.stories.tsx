import type { Meta, StoryObj } from "@storybook/react-vite";
import { Header } from "./Header.tsx";

/** The page title and the status line of the newest run. */
const meta = {
  title: "Shell/Header",
  component: Header,
  args: { status: "idle", running: false },
} satisfies Meta<typeof Header>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Nothing has run. */
export const Idle: Story = {};

/** A process is running, which marks the status with a pulsing dot. */
export const Running: Story = { args: { status: "running", running: true } };

/** The process exited cleanly. */
export const ExitedZero: Story = { args: { status: "exit 0" } };

/** The person stopped the run. */
export const Stopped: Story = { args: { status: "stopped" } };

/** The process failed and the first error is in the status. */
export const Failed: Story = {
  args: { status: "exit 1 (The gateway refused the connection)" },
};

/** The time limit passed with no exit. */
export const TimedOut: Story = { args: { status: "no exit: the time limit passed" } };

/** A version is loading before the first message: the status names the stage and the download's progress. */
export const Loading: Story = {
  args: { status: "loading: download 12.3 of 160.0 MB", running: true },
};

/** The loader is checking a built bundle by booting it. */
export const SmokeTesting: Story = { args: { status: "loading: smoke", running: true } };

/** Messages run on a Claude Code version that was downloaded and built in the browser. */
export const RunningVersion: Story = {
  args: { status: "exit 0", source: { version: "2.2.0", fromCache: false } },
};

/** The version was already built on an earlier visit, so nothing was downloaded. */
export const RunningFromCache: Story = {
  args: { status: "exit 0", source: { version: "2.2.0", fromCache: true } },
};

/** The header showing the deployed release tag, link, and relative-age hover tooltip. */
export const WithAppVersion: Story = {
  args: {
    status: "idle",
    appVersion: {
      version: "v1.1.0",
      tag: "v1.1.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.1.0",
      releasedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
      commit: "4e25d2b",
      builtAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    },
  },
};

/** A newer release was deployed while the tab held in-progress state, so a reload prompt shows. */
export const WithUpdateAvailable: Story = {
  args: {
    status: "running",
    running: true,
    appVersion: {
      version: "v1.0.0",
      tag: "v1.0.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
      releasedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      commit: "7c543c9",
      builtAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    },
    availableUpdate: {
      version: "v1.1.0",
      tag: "v1.1.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.1.0",
      releasedAt: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
      commit: "4e25d2b",
      builtAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
    },
  },
};

/** Asserts that a button's visible text matches `expected`. */
function assertButtonLabel(button: Readonly<HTMLElement>, expected: string): void {
  const actual = button.textContent;
  if (actual !== expected) {
    throw new Error(`expected ${expected}, got ${actual}`);
  }
}

/** Cycling the colour scheme button advances Auto, Light and Dark cleanly. */
export const CycleColorScheme: Story = {
  play: async ({ canvas, userEvent }) => {
    const toggle = canvas.getByRole("button", { name: /Theme:/ });
    assertButtonLabel(toggle, "Theme: Auto");
    await userEvent.click(toggle);
    assertButtonLabel(toggle, "Theme: Light");
    await userEvent.click(toggle);
    assertButtonLabel(toggle, "Theme: Dark");
    await userEvent.click(toggle);
    assertButtonLabel(toggle, "Theme: Auto");
  },
};
