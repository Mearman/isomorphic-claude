import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import type { HostState, PermissionAnswer } from "../sdk-host.ts";
import { HostPanel } from "./HostPanel.tsx";

/** A host with one permission request waiting and one line the CLI asked the page to show. */
const host: HostState = {
  read: 0,
  pending: [{ requestId: "r1", toolName: "Write", input: { file_path: "/work/notes.txt" } }],
  inputs: [],
  shown: ["Claude needs your permission to use Write"],
  outbox: [],
  ended: false,
};

/** What the page shows while it hosts a run as an SDK host: the permission requests waiting on the person, what the CLI asked it to show, and the control that ends the run's input. */
const meta = {
  title: "Shell/HostPanel",
  component: HostPanel,
  args: {
    host,
    onAnswer: fn<(requestId: string, answer: PermissionAnswer) => void>(),
    onEndInput: fn<() => void>(),
  },
} satisfies Meta<typeof HostPanel>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A request waits on the person. */
export const Asking: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Allow" }));
    await expect(args.onAnswer).toHaveBeenCalledWith("r1", "allow");
  },
};

/** The input has ended: nothing waits, and the control is spent. */
export const Ended: Story = { args: { host: { ...host, pending: [], ended: true } } };
