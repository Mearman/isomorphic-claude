// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderWithMantine } from "../testing/render.tsx";
import { Header } from "./Header.tsx";

afterEach(cleanup);

describe("Header", () => {
  it("shows the title and the status in #status", () => {
    renderWithMantine(<Header status="exit 0" running={false} />);

    expect(screen.getByRole("heading", { name: "Claude Code in the browser" })).toBeTruthy();
    expect(document.getElementById("status")?.textContent).toBe("exit 0");
  });

  it("marks the status as live only while running", () => {
    const { rerender } = renderWithMantine(<Header status="running" running />);
    expect(document.getElementById("status")?.hasAttribute("data-running")).toBe(true);

    rerender(<Header status="idle" running={false} />);
    expect(document.getElementById("status")?.hasAttribute("data-running")).toBe(false);
  });

  it("has no source line until a version has loaded", () => {
    renderWithMantine(<Header status="idle" running={false} />);

    expect(document.getElementById("source")).toBeNull();
  });

  it.each([
    [{ version: "4.5.6", fromCache: false }, "running Claude Code 4.5.6"],
    [{ version: "4.5.6", fromCache: true }, "running Claude Code 4.5.6 (from cache)"],
  ] as const)("says which version runs in #source: %j", (source, text) => {
    renderWithMantine(<Header status="idle" running={false} source={source} />);

    expect(document.getElementById("source")?.textContent).toBe(text);
  });
});
