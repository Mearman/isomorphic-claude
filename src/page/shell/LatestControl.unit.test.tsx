// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultLatest, type LatestSettings } from "isomorphic-claude-code/host/scenario.ts";
import { LatestControl } from "./LatestControl.tsx";

afterEach(cleanup);

function renderControl(latest: LatestSettings = defaultLatest): {
  onChange: ReturnType<typeof vi.fn<(patch: Partial<LatestSettings>) => void>>;
} {
  const onChange = vi.fn<(patch: Partial<LatestSettings>) => void>();
  render(<LatestControl latest={latest} onChange={onChange} />);

  return { onChange };
}

describe("LatestControl", () => {
  it("is off by default, with the public registry and the Linux platform, under the ids a script drives", () => {
    renderControl();

    const toggle = document.getElementById("latest");
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    expect(document.getElementById("registry")).toHaveProperty(
      "value",
      "https://registry.npmjs.org",
    );
    expect(document.getElementById("platform")?.textContent).toContain("linux-x64");
  });

  it("reports turning it on", async () => {
    const { onChange } = renderControl();
    await userEvent.click(screen.getByRole("button", { name: "Latest" }));

    expect(onChange).toHaveBeenCalledWith({ enabled: true });
  });

  it("shows it pressed when on", () => {
    renderControl({ ...defaultLatest, enabled: true });

    expect(document.getElementById("latest")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("reports an edited registry", async () => {
    const { onChange } = renderControl({ ...defaultLatest, registry: "" });
    const registry = document.getElementById("registry");
    if (registry === null) throw new Error("no #registry");
    await userEvent.type(registry, "h");

    expect(onChange).toHaveBeenCalledWith({ registry: "h" });
  });

  it("offers the four platforms and reports the one picked", async () => {
    const { onChange } = renderControl();
    await userEvent.click(screen.getByRole("button", { name: /platform/ }));
    const options = screen.getAllByRole("option").map((option) => option.textContent);

    expect(options).toEqual(["darwin-arm64", "linux-x64", "linux-x64-musl", "linux-arm64"]);

    await userEvent.click(screen.getByRole("option", { name: "linux-arm64" }));
    expect(onChange).toHaveBeenCalledWith({ platform: "linux-arm64" });
  });
});
