import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { assistant, done, init, lines } from "../stream.fixtures.ts";
import {
  failedTurn,
  manyToolsTurn,
  noteTurn,
  pendingToolTurn,
  plainReplyTurn,
  sentTurn,
  stoppedTurn,
  streamingTurn,
  toolCallTurn,
  toolErrorTurn,
} from "../turns.fixtures.ts";
import { Transcript } from "./Transcript.tsx";

/** The conversation: each message as the person sent it, and under it what the CLI wrote, read from its stream-json output. */
const meta = {
  title: "Shell/Transcript",
  component: Transcript,
  args: { running: false, turns: [], onSelectPrompt: fn<(prompt: string) => void>() },
} satisfies Meta<typeof Transcript>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Before the first message, with relay auth guidance and starter prompts. */
export const Empty: Story = {};

/** Empty state when hosted statically without a local relay server. */
export const EmptyStaticHosting: Story = { args: { hasRelay: false } };

/** An answer formatted with headings, lists, links and a fenced code block. */
export const MarkdownReply: Story = {
  args: {
    turns: [
      {
        prompt: "Inspect /work/a.txt",
        stdout: lines(
          init,
          assistant({
            type: "text",
            text: '## Findings\n\n- Read `/work/a.txt` with **2** lines\n- See [reference](https://example.com)\n\n```ts\nexport const secondLine = "second line";\n```',
          }),
          done,
        ),
        stderr: "",
        stopped: false,
      },
    ],
  },
};

/** A message that has no answer yet. */
export const Sent: Story = { args: { running: true, turns: [sentTurn] } };

/** An answer in plain text. */
export const PlainReply: Story = { args: { turns: [plainReplyTurn] } };

/** Text arriving while the process runs. */
export const StreamingText: Story = { args: { running: true, turns: [streamingTurn] } };

/** A tool call, shown closed. */
export const ToolCall: Story = { args: { turns: [toolCallTurn] } };

/** A tool call opened to show its answer. */
export const ToolCallOpen: Story = {
  args: { turns: [toolCallTurn] },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /Read/ }));
  },
};

/** A tool call that has not been answered. */
export const ToolCallPending: Story = { args: { running: true, turns: [pendingToolTurn] } };

/** A tool call whose answer is an error, opened. */
export const ToolCallError: Story = {
  args: { turns: [toolErrorTurn] },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /Read/ }));
  },
};

/** Twelve tool calls in one answer. */
export const ManyToolCalls: Story = { args: { turns: [manyToolsTurn] } };

/** A run that ended in an error. */
export const FailedRun: Story = { args: { turns: [failedTurn] } };

/** A run the person stopped. */
export const StoppedRun: Story = { args: { turns: [stoppedTurn] } };

/** Output that is not stream-json, such as a crash. */
export const UnparsedOutput: Story = { args: { turns: [noteTurn] } };

/** Several messages, each with its answer. */
export const Conversation: Story = {
  args: { turns: [plainReplyTurn, toolCallTurn, toolErrorTurn, failedTurn] },
};
