import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { memoryMachine, type MachineChoice } from "claude-runtime/host/machine.ts";
import { MachineControl } from "./MachineControl.tsx";

/** Which machine a run's tools work on: the in-memory one in the page, or a sandbox agent on this machine, named by its loopback port and a token held in page memory only. */
const meta = {
  title: "Shell/MachineControl",
  component: MachineControl,
  args: { machine: memoryMachine, onChange: fn<(patch: Partial<MachineChoice>) => void>() },
} satisfies Meta<typeof MachineControl>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The in-memory machine, as the page starts: no agent fields. */
export const Memory: Story = {};

/** A sandbox agent, with its port and a masked token typed. */
export const SandboxAgent: Story = {
  args: { machine: { kind: "remote", port: "41234", token: "example-token" } },
};
