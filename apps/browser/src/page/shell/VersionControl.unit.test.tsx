// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCode, type CodeChoice } from "claude-runtime/host/scenario.ts";
import { renderWithMantine } from "../testing/render.tsx";
import { VersionControl } from "./VersionControl.tsx";

afterEach(cleanup);

const RELEASES = [
  { version: "2.1.9", tags: ["latest"] },
  { version: "2.1.8", tags: [] },
];

function renderControl({
  code = defaultCode,
  releases = RELEASES,
}: { code?: CodeChoice; releases?: typeof RELEASES } = {}): {
  onChange: ReturnType<typeof vi.fn<(patch: Partial<CodeChoice>) => void>>;
} {
  const onChange = vi.fn<(patch: Partial<CodeChoice>) => void>();
  renderWithMantine(<VersionControl code={code} releases={releases} onChange={onChange} />);

  return { onChange };
}

describe("VersionControl", () => {
  it("starts on the latest tag, with the public registry and the Linux platform, under the ids a script drives", () => {
    renderControl();

    expect(document.getElementById("version")?.textContent).toContain("latest");
    expect(document.getElementById("registry")).toHaveProperty(
      "value",
      "https://registry.npmjs.org",
    );
    expect(document.getElementById("platform")?.textContent).toContain("linux-x64");
  });

  it("offers the latest tag and every listed version, newest first, and reports the one picked", async () => {
    const { onChange } = renderControl();
    await userEvent.click(screen.getByRole("button", { name: /version/ }));
    const options = screen.getAllByRole("option").map((option) => option.textContent);

    expect(options).toEqual(["latest", "2.1.9", "2.1.8"]);
    await userEvent.click(screen.getByRole("option", { name: "2.1.8" }));
    expect(onChange).toHaveBeenCalledWith({ version: "2.1.8" });
  });

  it("still shows a chosen version the registry has not listed", async () => {
    renderControl({ code: { ...defaultCode, version: "2.0.0" }, releases: [] });

    expect(document.getElementById("version")?.textContent).toContain("2.0.0");
    await userEvent.click(screen.getByRole("button", { name: /version/ }));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "latest",
      "2.0.0",
    ]);
  });

  it("reports an edited registry", async () => {
    const { onChange } = renderControl({ code: { ...defaultCode, registry: "" } });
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
