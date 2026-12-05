import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { LoadProgressCard } from "./LoadProgressCard.tsx";

/** Dedicated in-pane progress and error card while downloading, extracting, patching, and verifying a Claude Code release. */
const meta = {
  title: "Shell/LoadProgressCard",
  component: LoadProgressCard,
  args: {
    version: "latest",
    loading: null,
    failed: null,
    onCancel: fn<() => void>(),
    onRetry: fn<() => void>(),
    onSwitchVersion: fn<(version: string) => void>(),
  },
} satisfies Meta<typeof LoadProgressCard>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Resolving package metadata before download begins. */
export const Packument: Story = {
  args: { loading: { stage: "packument", read: 0, total: undefined } },
};

/** Mid-download with known total size. */
export const Downloading: Story = {
  args: { loading: { stage: "download", read: 84_000_000, total: 196_200_000 } },
};

/** Preparing the runtime modules after an OPFS download cache hit. */
export const BundlingFromCachedDownload: Story = {
  args: {
    version: "2.1.337",
    loading: {
      stage: "bundle",
      read: 0,
      total: undefined,
      detail: "mounting 4233 browser ESM modules",
      downloadFromCache: true,
    },
    elapsedSeconds: 3,
  },
};

/** Failure with retry and verified-version fallback actions. */
export const Failed: Story = {
  args: {
    version: "latest",
    failed: { stage: "download", message: "tarball checksum mismatch\nat internal stack" },
    fallbackVersion: "2.1.123",
  },
};
