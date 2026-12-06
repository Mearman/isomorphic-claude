import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import { Box } from "@mantine/core";
import { fn } from "storybook/test";
import { Toggle } from "../controls/Toggle.tsx";
import { Composer } from "./Composer.tsx";
import { Stop } from "./Stop.tsx";

/** The prompt box with Send and New chat. Enter sends and Shift+Enter adds a line; while a process runs both buttons are disabled and Stop is shown. */
const meta = {
  title: "Shell/Composer",
  component: Composer,
  args: {
    draft: "Read /work/a.txt and tell me its second line.",
    running: false,
    onDraft: fn<(value: string) => void>(),
    onSend: fn<() => void>(),
    onReset: fn<() => void>(),
  },
} satisfies Meta<typeof Composer>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Ready to send. */
export const Idle: Story = {};

/** An empty draft, which shows the placeholder. */
export const EmptyDraft: Story = { args: { draft: "" } };

/** A process is running: Send and New chat are disabled and Stop is beside them. */
export const Running: Story = {
  args: { running: true, children: <Stop running onStop={fn<() => void>()} /> },
};

/** A draft of several lines. */
export const MultiLineDraft: Story = {
  args: { draft: "Read /work/a.txt.\nList what is in it.\nThen tell me its second line." },
};

/** Enter sends the draft. */
export const SendsOnEnter: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "{Enter}");
    if (args.onSend.mock.calls.length === 0) throw new Error("Enter did not send");
  },
};

const withNarrowContainer: Decorator = (Story) => (
  <Box maw={360}>
    <Story />
  </Box>
);

/** On narrow viewports controls wrap beneath the prompt without crushing the text box. */
export const NarrowViewport: Story = {
  decorators: [withNarrowContainer],
  args: {
    children: (
      <>
        <Toggle active={false} onActiveChange={fn<(active: boolean) => void>()}>
          Terminal
        </Toggle>
        <Stop running={false} onStop={fn<() => void>()} />
      </>
    ),
  },
};
