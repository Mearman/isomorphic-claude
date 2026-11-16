import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Choice } from "./Choice.tsx";

/** One value from a short list, picked from a list that opens when the control is pressed. */
const meta = {
  title: "Controls/Choice",
  component: Choice,
  args: {
    label: "platform",
    values: ["darwin-arm64", "linux-x64", "linux-x64-musl", "linux-arm64"],
    value: "linux-x64",
    onChange: fn<(value: string) => void>(),
  },
} satisfies Meta<typeof Choice>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The value chosen, with the list closed. */
export const Closed: Story = {};

/** Pressing the control opens the list of values. */
export const Open: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /platform/ }));
  },
};
