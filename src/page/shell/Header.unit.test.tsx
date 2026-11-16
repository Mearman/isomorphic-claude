// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Header } from "./Header.tsx";

afterEach(cleanup);

describe("Header", () => {
  it("shows the title and the status in #status", () => {
    render(<Header status="exit 0" running={false} />);

    expect(screen.getByRole("heading", { name: "Claude Code in the browser" })).toBeTruthy();
    expect(document.getElementById("status")?.textContent).toBe("exit 0");
  });

  it("marks the status as live only while running", () => {
    const { rerender } = render(<Header status="running" running />);
    expect(document.getElementById("status")?.hasAttribute("data-running")).toBe(true);

    rerender(<Header status="idle" running={false} />);
    expect(document.getElementById("status")?.hasAttribute("data-running")).toBe(false);
  });
});
