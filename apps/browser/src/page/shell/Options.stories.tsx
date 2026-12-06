import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import {
  defaultCode,
  defaultOptions,
  type CodeChoice,
  type Credential,
} from "claude-runtime/host/scenario.ts";
import type { MachineChoice } from "claude-runtime/host/machine.ts";
import { Toggle } from "../controls/Toggle.tsx";
import { Options } from "./Options.tsx";

/** The gateway port, model, effort and time limit of the next message, as the person typed them. */
const meta = {
  title: "Shell/Options",
  component: Options,
  args: {
    options: defaultOptions,
    onChange: fn<(key: keyof typeof defaultOptions, value: string) => void>(),
  },
} satisfies Meta<typeof Options>;

export default meta;

type Story = StoryObj<typeof meta>;

/** What the options hold before anyone edits them. */
export const Defaults: Story = {};

/** A port below the lowest a person may name, which the next message refuses. */
export const InvalidPort: Story = { args: { options: { ...defaultOptions, gateway: "80" } } };

/** Values a person has changed. */
export const CustomValues: Story = {
  args: {
    options: {
      gateway: "20000",
      model: "a-custom-model",
      effort: "high",
      limit: "30",
      flags: "--max-turns 3",
      env: "DISABLE_TELEMETRY=1",
    },
  },
};

/** Every field cleared. */
export const Cleared: Story = {
  args: { options: { gateway: "", model: "", effort: "", limit: "", flags: "", env: "" } },
};

/** The row with the version control, on the latest tag as the page starts. */
export const WithVersionControl: Story = {
  args: {
    code: {
      settings: defaultCode,
      releases: [
        { version: "2.1.9", tags: ["latest"] },
        { version: "2.1.8", tags: [] },
      ],
      onChange: fn<(patch: Partial<CodeChoice>) => void>(),
    },
  },
};

/** The row with an older version chosen and a registry other than the public one. */
export const WithOlderVersion: Story = {
  args: {
    code: {
      settings: { version: "2.1.8", registry: "http://127.0.0.1:4873", platform: "linux-x64" },
      releases: [{ version: "2.1.8", tags: [] }],
      onChange: fn<(patch: Partial<CodeChoice>) => void>(),
    },
  },
};

/** The row with a sandbox agent chosen as the machine the tools work on. */
export const WithSandboxAgent: Story = {
  args: {
    machine: {
      settings: { kind: "remote", port: "41234", token: "example-token" },
      onChange: fn<(patch: Partial<MachineChoice>) => void>(),
    },
  },
};

/** Direct Anthropic API key mode (hides `#gateway`), custom relay URL, cache summary and advanced toggles. */
export const ApiKeyWithAdvancedControls: Story = {
  args: {
    credential: {
      settings: { kind: "apiKey", value: "sk-ant-example" },
      onChange: fn<(patch: Partial<Credential>) => void>(),
    },
    hasRelay: false,
    relayUrl: "https://relay.example",
    onRelayUrlChange: fn<(value: string) => void>(),
    code: {
      settings: defaultCode,
      releases: [{ version: "2.1.9", tags: ["latest"] }],
      onChange: fn<(patch: Partial<CodeChoice>) => void>(),
    },
    cache: {
      summary: { totalBytes: 431_500_000, downloadCount: 2, bundleCount: 1 },
      onClear: fn<() => void>(),
    },
    advancedToggles: (
      <Toggle id="exact" active={false} onActiveChange={fn<(active: boolean) => void>()}>
        Exact arguments
      </Toggle>
    ),
  },
};
