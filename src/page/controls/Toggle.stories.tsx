import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Toggle } from "./Toggle.tsx";

/** A button that stays pressed until it is pressed again, for a choice between on and off. */
const meta = {
  title: "Controls/Toggle",
  component: Toggle,
  args: { children: "Latest", onChange: fn<(isSelected: boolean) => void>() },
} satisfies Meta<typeof Toggle>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Off. */
export const Off: Story = {};

/** On, which fills it with the accent colour. */
export const On: Story = { args: { isSelected: true } };

/** Off and not available. */
export const Disabled: Story = { args: { isDisabled: true } };
