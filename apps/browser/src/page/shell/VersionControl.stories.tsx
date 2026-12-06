import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { defaultCode, type CodeChoice } from "claude-runtime/host/scenario.ts";
import { VersionControl } from "./VersionControl.tsx";

/** Which Claude Code version runs, picked from the registry's releases, with the registry to read them from and the platform package to take its code from. */
const meta = {
  title: "Shell/VersionControl",
  component: VersionControl,
  args: {
    code: defaultCode,
    releases: [
      { version: "2.1.9", tags: ["latest"] },
      { version: "2.1.8", tags: [] },
    ],
    onChange: fn<(patch: Partial<CodeChoice>) => void>(),
  },
} satisfies Meta<typeof VersionControl>;

export default meta;

type Story = StoryObj<typeof meta>;

/** As the page starts: the latest verified release. */
export const Verified: Story = {};

/** An older version picked: the next message loads that release. */
export const Older: Story = { args: { code: { ...defaultCode, version: "2.1.8" } } };

/** The unverified `latest` tag selected on a custom registry and macOS platform package. */
export const CustomRegistry: Story = {
  args: {
    code: { version: "latest", registry: "http://127.0.0.1:4873", platform: "darwin-arm64" },
  },
};

/** Compact inline mode with an OPFS cache summary and clear action, and advanced controls hidden. */
export const WithCacheSummary: Story = {
  args: {
    showAdvanced: false,
    cacheSummary: { totalBytes: 431_500_000, downloadCount: 2, bundleCount: 1 },
    onClearCache: fn<() => void>(),
  },
};

/** Empty OPFS cache disables the clear button. */
export const EmptyCache: Story = {
  args: {
    showAdvanced: false,
    cacheSummary: { totalBytes: 0, downloadCount: 0, bundleCount: 0 },
    onClearCache: fn<() => void>(),
  },
};
