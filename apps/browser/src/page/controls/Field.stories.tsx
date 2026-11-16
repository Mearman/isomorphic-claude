import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Field, TextAreaField } from "./Field.tsx";

/** A line of text a person types with its label beside it, and the several-line variant that has no visible label. */
const meta = {
  title: "Controls/Field",
  component: Field,
  args: { label: "model", inputId: "model", onChange: fn<(value: string) => void>() },
} satisfies Meta<typeof Field>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Nothing typed yet. */
export const Empty: Story = { args: { placeholder: "model name" } };

/** A value in the box. */
export const Filled: Story = { args: { defaultValue: "qwen3.8-27b", size: 14 } };

/** A value the field rejects, which the library marks invalid. */
export const Invalid: Story = {
  args: {
    label: "gateway port",
    defaultValue: "80",
    isInvalid: true,
    inputMode: "numeric",
    size: 6,
  },
};

/** A value longer than the box is wide. */
export const LongText: Story = {
  args: {
    defaultValue:
      "a-model-name-that-is-much-longer-than-the-box-the-person-was-given-to-type-it-in",
    size: 14,
  },
};

/** A field that cannot be edited. */
export const Disabled: Story = { args: { defaultValue: "medium", isDisabled: true } };

/** The several-line field with a short draft. */
export const MultiLine: StoryObj<typeof TextAreaField> = {
  render: (args) => <TextAreaField {...args} />,
  args: {
    "aria-label": "Prompt",
    placeholder: "Ask Claude Code to read, search or change the files.",
  },
};

/** The several-line field with a draft that runs to several lines. */
export const MultiLineFilled: StoryObj<typeof TextAreaField> = {
  render: (args) => <TextAreaField {...args} />,
  args: {
    "aria-label": "Prompt",
    defaultValue: "Read /work/a.txt.\nThen list what is in it,\nand tell me its second line.",
  },
};
