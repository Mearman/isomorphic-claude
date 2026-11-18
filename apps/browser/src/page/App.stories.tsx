import type { Meta, StoryObj } from "@storybook/react-vite";
import { App } from "./App.tsx";

/** A registry that lists nothing and a loader that is never asked: the stories show the page unused. */
const args = {
  loadCode: async () => new Promise<never>(() => undefined),
  listReleases: async () => Promise.resolve([]),
};

/** The whole chat page. It starts idle and keeps its own state, so the stories show it unused; sending a message would start a process in a hidden frame, which Storybook serves as an inert page. */
const meta = {
  title: "Page/App",
  component: App,
  parameters: { layout: "fullscreen" },
  args,
} satisfies Meta<typeof App>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A page that has not been used. */
export const Idle: Story = {};

/** The page on a narrow screen, where the file tree moves under the transcript. */
export const Narrow: Story = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

/** Typing in the prompt changes the draft. */
export const Typing: Story = {
  play: async ({ canvas, userEvent }) => {
    const prompt = canvas.getByRole("textbox", { name: "Prompt" });
    await userEvent.clear(prompt);
    await userEvent.type(prompt, "List the files");
  },
};
