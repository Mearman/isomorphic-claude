import type { Meta, StoryObj } from "@storybook/react-vite";
import { FileTree } from "./FileTree.tsx";

/** The files under /work with their content. The CLI's own records, which the page keeps for resuming, are not listed. */
const meta = {
  title: "Shell/FileTree",
  component: FileTree,
  args: { files: {} },
} satisfies Meta<typeof FileTree>;

export default meta;

type Story = StoryObj<typeof meta>;

/** No files. */
export const Empty: Story = {};

/** A few small files, which are listed by path. */
export const FewFiles: Story = {
  args: {
    files: {
      "/work/b.txt": "beta\n",
      "/work/a.txt": "alpha line\nsecond line\n",
      "/work/notes/todo.md": "- read the files\n",
    },
  },
};

/** A file with enough lines to need its own scroll. */
export const LongFile: Story = {
  args: {
    files: {
      "/work/log.txt": Array.from({ length: 80 }, (_, index) => `entry ${String(index + 1)}`).join(
        "\n",
      ),
    },
  },
};

/** A file whose line is longer than the panel is wide. */
export const LongLine: Story = {
  args: { files: { "/work/minified.js": `const x = "${"abcdefghij".repeat(30)}";` } },
};

/** Records outside /work are kept for resuming and not listed. */
export const HidesRecords: Story = {
  args: { files: { "/work/a.txt": "alpha\n", "/home/.claude/session.jsonl": "{}\n" } },
};
