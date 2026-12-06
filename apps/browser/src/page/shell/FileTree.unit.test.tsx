// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithMantine } from "../testing/render.tsx";
import { FileTree } from "./FileTree.tsx";

afterEach(cleanup);

describe("FileTree", () => {
  it("lists files under /work with count and content, excluding CLI records", () => {
    renderWithMantine(
      <FileTree
        files={{
          "/work/b.txt": "second",
          "/work/a.txt": "alpha line\nsecond line\n",
          "/home/user/.claude/projects/p/s.jsonl": "{}",
        }}
      />,
    );
    const tree = document.getElementById("files");

    expect(tree?.textContent).toContain("2 files");
    expect(tree?.querySelectorAll("pre")).toHaveLength(2);
    expect(tree?.textContent).toContain("/work/a.txt");
    expect(tree?.textContent).toContain("alpha line\nsecond line\n");
    expect(tree?.textContent).toContain("/work/b.txt");
    expect(tree?.textContent).toContain("second");
    expect(tree?.textContent).not.toContain("s.jsonl");
  });

  it("shows 0 files when empty without /work files", () => {
    renderWithMantine(<FileTree files={{}} />);

    const tree = document.getElementById("files");
    expect(tree?.textContent).toContain("0 files");
    expect(tree?.querySelectorAll("pre")).toHaveLength(0);
  });

  it("collapses snapshots larger than 5 files by default except modified paths and toggles cards", async () => {
    const files: Record<string, string> = {
      "/work/f1.txt": "1",
      "/work/f2.txt": "2",
      "/work/f3.txt": "3",
      "/work/f4.txt": "4",
      "/work/f5.txt": "5",
      "/work/f6.txt": "6",
    };
    renderWithMantine(<FileTree files={files} modifiedPaths={new Set(["/work/f3.txt"])} />);

    expect(screen.getByText("6 files")).toBeTruthy();
    expect(screen.getByText("modified")).toBeTruthy();

    const f1Toggle = screen.getByRole("button", { name: "/work/f1.txt" });
    const f3Toggle = screen.getByRole("button", { name: "/work/f3.txt (modified)" });
    expect(f1Toggle.getAttribute("aria-expanded")).toBe("false");
    expect(f3Toggle.getAttribute("aria-expanded")).toBe("true");

    await userEvent.click(f1Toggle);
    expect(f1Toggle.getAttribute("aria-expanded")).toBe("true");

    await userEvent.click(f3Toggle);
    expect(f3Toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("provides per-file Copy and Download buttons with distinct accessible labels", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const originalCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    const createObjectUrl = vi.fn(() => "blob:file");
    const revokeObjectUrl = vi.fn<() => void>();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectUrl,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectUrl,
      configurable: true,
      writable: true,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    try {
      renderWithMantine(
        <FileTree
          files={{
            "/work/a.txt": "alpha",
            "/work/b.txt": "beta",
          }}
        />,
      );

      await userEvent.click(screen.getByRole("button", { name: "Copy /work/a.txt" }));
      expect(writeText).toHaveBeenCalledWith("alpha");
      expect(screen.getByRole("button", { name: "Copied /work/a.txt" })).toBeTruthy();

      await userEvent.click(screen.getByRole("button", { name: "Download /work/b.txt" }));
      expect(createObjectUrl).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectUrl).toHaveBeenCalledWith("blob:file");
    } finally {
      clickSpy.mockRestore();
      if (originalCreateObjectUrl === undefined) {
        Reflect.deleteProperty(URL, "createObjectURL");
      } else {
        Object.defineProperty(URL, "createObjectURL", originalCreateObjectUrl);
      }
      if (originalRevokeObjectUrl === undefined) {
        Reflect.deleteProperty(URL, "revokeObjectURL");
      } else {
        Object.defineProperty(URL, "revokeObjectURL", originalRevokeObjectUrl);
      }
    }
  });

  it("supports creating, uploading, editing and deleting files when editable", async () => {
    const onSaveFile = vi.fn<(path: string, content: string) => void>();
    const onDeleteFile = vi.fn<(path: string) => void>();

    renderWithMantine(
      <FileTree
        files={{ "/work/a.txt": "alpha" }}
        editable
        onSaveFile={onSaveFile}
        onDeleteFile={onDeleteFile}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "+ New file" }));
    await userEvent.type(screen.getByLabelText("New file path"), "notes.md");
    await userEvent.type(screen.getByLabelText("New file content"), "# Notes");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(onSaveFile).toHaveBeenCalledWith("/work/notes.md", "# Notes");

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (fileInput === null) throw new Error("missing upload input");
    expect(fileInput.multiple).toBe(true);
    const uploaded = new File(["uploaded text"], "upload.txt", { type: "text/plain" });
    await userEvent.upload(fileInput, uploaded);
    expect(onSaveFile).toHaveBeenCalledWith("/work/upload.txt", "uploaded text");

    await userEvent.click(screen.getByRole("button", { name: "Edit /work/a.txt" }));
    const editor = screen.getByLabelText("Edit content of /work/a.txt");
    await userEvent.clear(editor);
    await userEvent.type(editor, "updated alpha");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSaveFile).toHaveBeenCalledWith("/work/a.txt", "updated alpha");

    await userEvent.click(screen.getByRole("button", { name: "Delete /work/a.txt" }));
    expect(onDeleteFile).toHaveBeenCalledWith("/work/a.txt");
  });
});
