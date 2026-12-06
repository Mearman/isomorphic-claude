// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithMantine } from "../testing/render.tsx";
import { Choice } from "./Choice.tsx";

afterEach(cleanup);

type Mode = "fast" | "balanced" | "thorough";

const VALUES: readonly Mode[] = ["fast", "balanced", "thorough"];

const LABELS: Readonly<Record<Mode, string>> = {
  fast: "Fast mode",
  balanced: "Balanced mode",
  thorough: "Thorough mode",
};

describe("Choice", () => {
  it("renders raw values and data-value attributes when labels are omitted", async () => {
    const onChange = vi.fn<(value: Mode) => void>();
    renderWithMantine(
      <Choice
        label="mode"
        triggerId="mode-choice"
        values={VALUES}
        value="balanced"
        onChange={onChange}
      />,
    );

    const trigger = document.getElementById("mode-choice");
    expect(trigger?.textContent).toBe("balanced");
    expect(trigger?.getAttribute("data-value")).toBe("balanced");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    await userEvent.click(trigger ?? document.body);
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");

    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(VALUES);
    expect(options.map((option) => option.getAttribute("data-value"))).toEqual(VALUES);
    expect(screen.getByRole("option", { name: "balanced" }).getAttribute("aria-selected")).toBe(
      "true",
    );

    await userEvent.click(screen.getByRole("option", { name: "thorough" }));
    expect(onChange).toHaveBeenCalledWith("thorough");
  });

  it("renders human-readable labels while preserving underlying data-value and onChange values", async () => {
    const onChange = vi.fn<(value: Mode) => void>();
    renderWithMantine(
      <Choice
        label="mode"
        triggerId="mode-choice"
        values={VALUES}
        value="fast"
        labels={LABELS}
        onChange={onChange}
      />,
    );

    const trigger = document.getElementById("mode-choice");
    expect(trigger?.textContent).toBe("Fast mode");
    expect(trigger?.getAttribute("data-value")).toBe("fast");

    await userEvent.click(trigger ?? document.body);
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Fast mode",
      "Balanced mode",
      "Thorough mode",
    ]);
    expect(options.map((option) => option.getAttribute("data-value"))).toEqual(VALUES);

    await userEvent.click(screen.getByRole("option", { name: "Thorough mode" }));
    expect(onChange).toHaveBeenCalledWith("thorough");
  });
});
