// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "./markdown.tsx";
import { renderWithMantine } from "./testing/render.tsx";

afterEach(cleanup);

describe("Markdown", () => {
  it("renders ATX headings h1 through h4 and horizontal rules", () => {
    renderWithMantine(
      <Markdown
        text={[
          "# Heading One",
          "## Heading Two",
          "### Heading Three",
          "#### Heading Four",
          "",
          "---",
        ].join("\n")}
      />,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Heading One" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Heading Two" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 3, name: "Heading Three" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 4, name: "Heading Four" })).toBeTruthy();
    expect(screen.getByRole("separator")).toBeTruthy();
  });

  it("renders inline formatting while leaving snake_case identifiers and spaced asterisks intact", () => {
    const { container } = renderWithMantine(
      <Markdown text="Use **bold**, *em*, _also em_, ~~old~~, `inline_code`, foo_bar_baz and 2 * 3 * 4." />,
    );

    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(Array.from(container.querySelectorAll("em")).map((el) => el.textContent)).toEqual([
      "em",
      "also em",
    ]);
    expect(container.querySelector("del")?.textContent).toBe("old");
    expect(container.querySelector("code")?.textContent).toBe("inline_code");
    expect(container.textContent).toContain("foo_bar_baz");
    expect(container.textContent).toContain("2 * 3 * 4");
  });

  it("renders safe http/https links as external anchors and unsafe links as plain text", () => {
    const { container } = renderWithMantine(
      <Markdown
        text={[
          "See [docs](https://example.com/a_(b)) and [local](http://127.0.0.1:8080/ok).",
          "Ignore [xss](javascript:alert(1)) and [data](data:text/html,<script>alert(1)</script>).",
        ].join("\n")}
      />,
    );

    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/a_(b)");
    expect(links[0]?.getAttribute("target")).toBe("_blank");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(links[1]?.getAttribute("href")).toBe("http://127.0.0.1:8080/ok");

    expect(screen.getByText("xss")).toBeTruthy();
    expect(screen.getByText("data")).toBeTruthy();
    expect(container.textContent).not.toContain("javascript:");
  });

  it("escapes raw HTML tags as plain text without evaluating DOM elements", () => {
    const raw = '<script>alert("xss")</script>\n<img src=x onerror="alert(1)">';
    const { container } = renderWithMantine(<Markdown text={raw} />);

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain('<script>alert("xss")</script>');
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("renders fenced code blocks with language label and working Copy/Copied button", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { container } = renderWithMantine(
      <Markdown text={"```ts\nconst answer = 42;\n```\n\n```\nplain block\n```"} />,
    );

    expect(screen.getByText("ts")).toBeTruthy();
    expect(screen.getByText("code")).toBeTruthy();
    const preBlocks = Array.from(container.querySelectorAll("pre"));
    expect(preBlocks).toHaveLength(2);
    expect(preBlocks[0]?.textContent).toBe("const answer = 42;");
    expect(preBlocks[1]?.textContent).toBe("plain block");

    const copyButtons = screen.getAllByRole("button", { name: "Copy" });
    expect(copyButtons).toHaveLength(2);
    await userEvent.click(copyButtons[0] ?? document.body);
    expect(writeText).toHaveBeenCalledWith("const answer = 42;");
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
  });

  it("renders unordered lists, ordered lists, nested lists and blockquotes", () => {
    const { container } = renderWithMantine(
      <Markdown
        text={[
          "- alpha",
          "  - nested",
          "- beta",
          "",
          "3. third",
          "4. fourth",
          "",
          "> Note **important** detail",
        ].join("\n")}
      />,
    );

    const unordered = container.querySelectorAll("ul");
    expect(unordered.length).toBeGreaterThanOrEqual(2);
    const ordered = container.querySelector("ol");
    expect(ordered).not.toBeNull();
    expect(ordered?.getAttribute("start")).toBe("3");
    expect(screen.getByText("alpha")).toBeTruthy();
    expect(screen.getByText("nested")).toBeTruthy();
    expect(screen.getByText("third")).toBeTruthy();
    expect(screen.getByText("fourth")).toBeTruthy();

    const quote = container.querySelector("blockquote");
    expect(quote).not.toBeNull();
    expect(quote?.textContent).toContain("Note important detail");
  });

  it("renders unclosed streaming code fences gracefully", () => {
    const { container } = renderWithMantine(<Markdown text={"```python\nprint('streaming')"} />);

    expect(screen.getByText("python")).toBeTruthy();
    expect(container.querySelector("pre")?.textContent).toBe("print('streaming')");
  });
});
