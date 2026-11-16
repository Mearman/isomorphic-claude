import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { defaultLatest, type LatestSettings } from "isomorphic-claude-code/host/scenario.ts";
import { LatestControl } from "./LatestControl.tsx";

/** The opt-in to the newest Claude Code: a toggle that is off by default because the download is large, the registry to read it from and the platform package to take its code from. */
const meta = {
  title: "Shell/LatestControl",
  component: LatestControl,
  args: { latest: defaultLatest, onChange: fn<(patch: Partial<LatestSettings>) => void>() },
} satisfies Meta<typeof LatestControl>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Off, as the page starts. */
export const Off: Story = {};

/** On: the next message loads the newest Claude Code first. */
export const On: Story = { args: { latest: { ...defaultLatest, enabled: true } } };

/** A registry other than the public one, and a macOS platform package. */
export const CustomRegistry: Story = {
  args: {
    latest: { enabled: true, registry: "http://127.0.0.1:4873", platform: "darwin-arm64" },
  },
};
