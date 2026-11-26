import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { STARTING_FILES } from "claude-runtime/host/scenario.ts";
import { RunnerFrame } from "./RunnerFrame.tsx";

/** Hosts one CLI process in a hidden frame. It draws nothing, so these stories show what it hosts through the document: Storybook serves an inert page at the frame's address, where the app serves the process. */
const meta = {
  title: "Page/RunnerFrame",
  component: RunnerFrame,
  args: { run: null, onMessage: fn<() => void>() },
} satisfies Meta<typeof RunnerFrame>;

export default meta;

type Story = StoryObj<typeof meta>;

/** No run, so no frame. */
export const NoRun: Story = {};

/** A run in flight: one hidden frame hosts it. */
export const Hosting: Story = {
  args: {
    run: {
      id: 1,
      bundle: { bundle: "export {};", assets: {} },
      scenario: { args: [], env: {}, files: STARTING_FILES, cwd: "/work", timeoutMs: 60_000 },
      host: null,
      cuts: [],
      seen: 0,
    },
  },
  play: ({ canvasElement }) => {
    if (canvasElement.querySelector("iframe[hidden]") === null) throw new Error("no hidden frame");
  },
};
