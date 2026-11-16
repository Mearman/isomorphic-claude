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

/** Latest mode is loading before the first message: the status names the stage and the download's progress. */
export const LoadingLatest: Story = {
  args: { status: "latest: download 12.3 of 160.0 MB", running: true },
};

/** Latest mode is checking a built bundle by booting it. */
export const SmokeTesting: Story = { args: { status: "latest: smoke", running: true } };

/** Messages run on the build-time bundle. */
export const RunningBuildTime: Story = {
  args: { status: "exit 0", source: { kind: "build", version: "2.1.309" } },
};

/** Messages run on the newest Claude Code, downloaded and built in the browser. */
export const RunningLatest: Story = {
  args: { status: "exit 0", source: { kind: "latest", version: "2.2.0", fromCache: false } },
};

/** The newest Claude Code was already built on an earlier visit, so nothing was downloaded. */
export const RunningLatestFromCache: Story = {
  args: { status: "exit 0", source: { kind: "latest", version: "2.2.0", fromCache: true } },
};

/** Something failed on the way to the newest Claude Code: the line names the stage and the message, and the build-time bundle runs. */
export const FellBack: Story = {
  args: {
    status: "exit 0",
    source: {
      kind: "fallback",
      version: "2.1.309",
      stage: "download",
      message: "the tarball did not match its integrity",
    },
  },
};
