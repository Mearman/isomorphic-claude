// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCode, type CodeChoice } from "claude-runtime/host/scenario.ts";
import { CLAUDE_VERSIONS, describeVersionCompatibility } from "claude-runtime/latest/versions.ts";
import { renderWithMantine } from "../testing/render.tsx";
import { VersionAdvancedControls, VersionControl } from "./VersionControl.tsx";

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
  it("starts on the latest verified version, with the public registry and the Linux platform", () => {
    renderControl();

    expect(document.getElementById("version")?.textContent).toContain(CLAUDE_VERSIONS.latestTested);
    expect(document.getElementById("version-compat")?.getAttribute("data-compat")).toBe("verified");
    expect(document.getElementById("version-compat")?.textContent).toBe(
      describeVersionCompatibility(CLAUDE_VERSIONS.latestTested),
    );
    expect(document.getElementById("registry")).toHaveProperty(
      "value",
      "https://registry.npmjs.org",
    );
    expect(document.getElementById("platform")?.textContent).toContain("linux-x64");
  });

  it("offers the latest tag, every listed version, and the selected version, and reports the one picked", async () => {
    const { onChange } = renderControl();
    await userEvent.click(screen.getByRole("button", { name: /version/ }));
    const options = screen.getAllByRole("option").map((option) => option.textContent);

    expect(options).toEqual(["latest", "2.1.9", "2.1.8", CLAUDE_VERSIONS.latestTested]);
    await userEvent.click(screen.getByRole("option", { name: "2.1.8" }));
    expect(onChange).toHaveBeenCalledWith({ version: "2.1.8" });
  });

  it("shows compatibility warnings for unverified tags, untested newer, and older releases", () => {
    renderControl({ code: { ...defaultCode, version: "latest" } });
    expect(document.getElementById("version-compat")?.getAttribute("data-compat")).toBe("tag");
    expect(document.getElementById("version-compat")?.textContent).toContain(
      "unverified latest tag",
    );
    cleanup();

    renderControl({ code: { ...defaultCode, version: "9.9.9" } });
    expect(document.getElementById("version-compat")?.getAttribute("data-compat")).toBe(
      "untested-newer",
    );
    cleanup();

    renderControl({ code: { ...defaultCode, version: "2.0.0" } });
    expect(document.getElementById("version-compat")?.getAttribute("data-compat")).toBe(
      "untested-older",
    );
    cleanup();

    renderControl({ code: { ...defaultCode, version: "2.1.346" } });
    expect(document.getElementById("version-compat")?.getAttribute("data-compat")).toBe(
      "known-broken",
    );
    expect(document.getElementById("version-compat")?.textContent).toContain("known incompatible");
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

  it("hides advanced controls when showAdvanced is false while keeping #version and #version-compat", () => {
    renderWithMantine(
      <VersionControl
        code={defaultCode}
        releases={RELEASES}
        error="offline"
        showAdvanced={false}
        onChange={vi.fn<(patch: Partial<CodeChoice>) => void>()}
      />,
    );

    expect(document.getElementById("version")).not.toBeNull();
    expect(document.getElementById("version-compat")).not.toBeNull();
    expect(document.getElementById("registry")).toBeNull();
    expect(document.getElementById("releases-error")).toBeNull();
    expect(document.getElementById("platform")).toBeNull();
  });

  it("renders VersionAdvancedControls independently with registry, error and platform", async () => {
    const onChange = vi.fn<(patch: Partial<CodeChoice>) => void>();
    renderWithMantine(
      <VersionAdvancedControls code={defaultCode} error="timeout" onChange={onChange} />,
    );

    expect(document.getElementById("registry")).not.toBeNull();
    expect(document.getElementById("releases-error")?.textContent).toContain("timeout");
    await userEvent.click(screen.getByRole("button", { name: /platform/ }));
    await userEvent.click(screen.getByRole("option", { name: "darwin-arm64" }));
    expect(onChange).toHaveBeenCalledWith({ platform: "darwin-arm64" });
  });

  it("renders the OPFS cache summary and disables #clear-cache when empty or clearing", async () => {
    const onClearCache = vi.fn<() => void>();
    const { rerender } = renderWithMantine(
      <VersionControl
        code={defaultCode}
        releases={RELEASES}
        cacheSummary={{ totalBytes: 431_500_000, downloadCount: 2, bundleCount: 1 }}
        onClearCache={onClearCache}
        onChange={vi.fn<(patch: Partial<CodeChoice>) => void>()}
      />,
    );

    expect(document.getElementById("version-cache")?.textContent).toBe("Cache: 431.5 MB");
    const clearButton = document.getElementById("clear-cache");
    if (clearButton === null) throw new Error("missing #clear-cache");
    expect(clearButton.hasAttribute("disabled")).toBe(false);
    await userEvent.click(clearButton);
    expect(onClearCache).toHaveBeenCalledTimes(1);

    rerender(
      <VersionControl
        code={defaultCode}
        releases={RELEASES}
        cacheSummary={{ totalBytes: 431_500_000, downloadCount: 2, bundleCount: 1 }}
        clearingCache
        onClearCache={onClearCache}
        onChange={vi.fn<(patch: Partial<CodeChoice>) => void>()}
      />,
    );
    expect(document.getElementById("clear-cache")?.hasAttribute("disabled")).toBe(true);

    rerender(
      <VersionControl
        code={defaultCode}
        releases={RELEASES}
        cacheSummary={{ totalBytes: 0, downloadCount: 0, bundleCount: 0 }}
        onClearCache={onClearCache}
        onChange={vi.fn<(patch: Partial<CodeChoice>) => void>()}
      />,
    );
    expect(document.getElementById("version-cache")?.textContent).toBe("Cache: empty");
    expect(document.getElementById("clear-cache")?.hasAttribute("disabled")).toBe(true);
  });
});
