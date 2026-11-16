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

  it("has no source line until latest mode has decided", () => {
    render(<Header status="idle" running={false} />);

    expect(document.getElementById("source")).toBeNull();
  });

  it.each([
    [{ kind: "build", version: "1.2.3" }, "running build-time 1.2.3"],
    [{ kind: "latest", version: "4.5.6", fromCache: false }, "running latest 4.5.6"],
    [
      { kind: "fallback", version: "1.2.3", stage: "smoke", message: "exit 1" },
      "fell back to build-time 1.2.3: smoke: exit 1",
    ],
  ] as const)("says which bundle runs in #source: %j", (source, text) => {
    render(<Header status="idle" running={false} source={source} />);

    expect(document.getElementById("source")?.textContent).toBe(text);
    expect(document.getElementById("source")?.getAttribute("data-kind")).toBe(source.kind);
  });
});
