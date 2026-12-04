// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithMantine } from "../testing/render.tsx";
import { Stop } from "./Stop.tsx";

afterEach(cleanup);

describe("Stop", () => {
  it("shows nothing while idle, and Escape does nothing", async () => {
    const onStop = vi.fn<() => void>();
    const { container } = renderWithMantine(<Stop running={false} onStop={onStop} />);
    await userEvent.keyboard("{Escape}");

    expect(container.querySelector("#stop")).toBeNull();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("stops from the button while running", async () => {
    const onStop = vi.fn<() => void>();
    renderWithMantine(<Stop running onStop={onStop} />);
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));

    expect(document.getElementById("stop")).not.toBeNull();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("stops on Escape anywhere on the page while running", async () => {
    const onStop = vi.fn<() => void>();
    renderWithMantine(<Stop running onStop={onStop} />);
    await userEvent.keyboard("{Escape}");

    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("stops listening for Escape once the run ends", async () => {
    const onStop = vi.fn<() => void>();
    const view = renderWithMantine(<Stop running onStop={onStop} />);
    view.rerender(<Stop running={false} onStop={onStop} />);
    await userEvent.keyboard("{Escape}");

    expect(onStop).not.toHaveBeenCalled();
  });
});
