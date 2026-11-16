// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FileTree } from "./FileTree.tsx";

afterEach(cleanup);

describe("FileTree", () => {
  it("lists the files under /work by path with their content, and leaves the CLI's records out", () => {
    render(
      <FileTree
        files={{
          "/work/b.txt": "second",
          "/work/a.txt": "alpha line\nsecond line\n",
          "/home/user/.claude/projects/p/s.jsonl": "{}",
        }}
      />,
    );
    const tree = document.getElementById("files");

    expect(tree?.querySelectorAll("pre")).toHaveLength(2);
    expect(tree?.textContent).toBe("/work/a.txtalpha line\nsecond line\n/work/b.txtsecond");
  });

  it("is empty without files", () => {
    render(<FileTree files={{}} />);

    expect(document.getElementById("files")?.children).toHaveLength(0);
  });
});
