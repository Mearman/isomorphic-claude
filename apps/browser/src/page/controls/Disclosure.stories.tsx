import type { Meta, StoryObj } from "@storybook/react-vite";
import { Disclosure } from "./Disclosure.tsx";

/** A summary that opens to show more beneath it. The summary is a button, so the keyboard and assistive technology open it as a mouse does. */
const meta = {
  title: "Controls/Disclosure",
  component: Disclosure,
  args: { summary: "Raw output and messages from the CLI", children: "alpha line\nsecond line" },
} satisfies Meta<typeof Disclosure>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Closed, which is how a disclosure starts. */
export const Closed: Story = {};

/** Open from the start. */
export const Open: Story = { args: { defaultExpanded: true } };

/** An open disclosure whose body runs to many lines. */
export const LongBody: Story = {
  args: {
    defaultExpanded: true,
    children: Array.from({ length: 40 }, (_, index) => `line ${String(index + 1)}`).join("\n"),
  },
};

/** A disclosure that cannot be opened. */
export const Disabled: Story = { args: { isDisabled: true } };

/** Opens when its summary is pressed. */
export const OpensOnPress: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button"));
  },
};
