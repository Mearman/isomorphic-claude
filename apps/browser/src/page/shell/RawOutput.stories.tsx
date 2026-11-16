import type { Meta, StoryObj } from "@storybook/react-vite";
import { failedTurn, noteTurn, plainReplyTurn } from "../turns.fixtures.ts";
import { RawOutput } from "./RawOutput.tsx";

/** The CLI's raw standard output and standard error for the newest message, in a disclosure that starts closed. */
const meta = {
  title: "Shell/RawOutput",
  component: RawOutput,
  args: { turn: undefined },
} satisfies Meta<typeof RawOutput>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Before the first message, opened. */
export const Empty: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button"));
  },
};

/** The output of a plain answer, opened. */
export const WithOutput: Story = {
  args: { turn: plainReplyTurn },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button"));
  },
};

/** Output and standard error together, opened. */
export const WithStderr: Story = {
  args: { turn: noteTurn },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button"));
  },
};

/** A failed run, closed. */
export const Closed: Story = { args: { turn: failedTurn } };
