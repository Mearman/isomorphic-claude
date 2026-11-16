import type { Meta, StoryObj } from "@storybook/react-vite";
import type { PressEvent } from "react-aria-components";
import { fn } from "storybook/test";
import { Button } from "./Button.tsx";

/** The control a person presses to act. It has two weights: plain for the usual action and primary for the one the page wants. */
const meta = {
  title: "Controls/Button",
  component: Button,
  args: { children: "Send", onPress: fn<(event: PressEvent) => void>() },
} satisfies Meta<typeof Button>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The default weight, for an action that is not the main one. */
export const Plain: Story = {};

/** The weight of the action the page wants a person to take. */
export const Primary: Story = { args: { variant: "primary" } };

/** A plain button that cannot be pressed. */
export const Disabled: Story = { args: { isDisabled: true } };

/** A primary button that cannot be pressed, as Send is while a process runs. */
export const PrimaryDisabled: Story = { args: { variant: "primary", isDisabled: true } };

/** A label long enough to need the room the button gives it. */
export const LongLabel: Story = {
  args: { children: "Start a new conversation with the starting files and no session to resume" },
};
