import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { defaultOptions } from "../scenario.ts";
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
  args: { options: { gateway: "20000", model: "a-custom-model", effort: "high", limit: "30" } },
};

/** Every field cleared. */
export const Cleared: Story = {
  args: { options: { gateway: "", model: "", effort: "", limit: "" } },
};
