import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { Stop } from "./Stop.tsx";

/** The control that stops a run, shown only while one is going. Escape stops it as well, anywhere on the page. */
const meta = {
  title: "Shell/Stop",
  component: Stop,
  args: { running: true, onStop: fn<() => void>() },
} satisfies Meta<typeof Stop>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A run is going, so the control is shown. */
export const Running: Story = {};

/** No run, so nothing is drawn. */
export const Hidden: Story = { args: { running: false } };

/** Escape stops the run from anywhere on the page, not only from the button. */
export const StopsOnEscape: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Stop" }));
    await userEvent.keyboard("{Escape}");
    await expect(args.onStop).toHaveBeenCalledTimes(2);
  },
};
