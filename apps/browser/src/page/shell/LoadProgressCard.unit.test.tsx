// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithMantine } from "../testing/render.tsx";
import { LoadProgressCard } from "./LoadProgressCard.tsx";

afterEach(cleanup);

describe("LoadProgressCard", () => {
  it("renders nothing when idle without loading or error state", () => {
    const { container } = renderWithMantine(
      <LoadProgressCard version="latest" loading={null} failed={null} />,
    );

    expect(document.getElementById("load-progress")).toBeNull();
    expect(document.getElementById("load-error")).toBeNull();
    expect(container.querySelector("#load-progress")).toBeNull();
  });

  it("shows stage checklist, progress detail, OPFS hint, and cancel button while loading", async () => {
    const onCancel = vi.fn<() => void>();
    renderWithMantine(
      <LoadProgressCard
        version="2.1.337"
        loading={{
          stage: "bundle",
          read: 0,
          total: undefined,
          detail: "mounting 4233 browser ESM modules",
        }}
        failed={null}
        elapsedSeconds={4}
        onCancel={onCancel}
      />,
    );

    const card = document.getElementById("load-progress");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Preparing Claude Code (2.1.337)");
    expect(card?.textContent).toContain("loading: bundle (mounting 4233 browser ESM modules, 4s)");
    expect(card?.textContent).toContain("OPFS");

    expect(card?.querySelector('[data-stage="packument"]')?.getAttribute("data-state")).toBe(
      "done",
    );
    expect(card?.querySelector('[data-stage="download"]')?.getAttribute("data-state")).toBe("done");
    expect(card?.querySelector('[data-stage="extract"]')?.getAttribute("data-state")).toBe("done");
    expect(card?.querySelector('[data-stage="bundle"]')?.getAttribute("data-state")).toBe("active");
    expect(card?.querySelector('[data-stage="smoke"]')?.getAttribute("data-state")).toBe("pending");

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders failure alert with first error line, Try again, and verified fallback switch", async () => {
    const onRetry = vi.fn<() => void>();
    const onSwitchVersion = vi.fn<(version: string) => void>();
    renderWithMantine(
      <LoadProgressCard
        version="latest"
        loading={null}
        failed={{ stage: "smoke", message: "timed out\nat Worker.onMessage" }}
        fallbackVersion="2.1.123"
        onRetry={onRetry}
        onSwitchVersion={onSwitchVersion}
      />,
    );

    const alert = document.getElementById("load-error");
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("smoke");
    expect(alert?.textContent).toContain("timed out");
    expect(alert?.textContent).not.toContain("Worker.onMessage");
    expect(document.getElementById("use-verified-version")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Switch to verified (2.1.123)" }));
    expect(onSwitchVersion).toHaveBeenCalledWith("2.1.123");
  });
});
