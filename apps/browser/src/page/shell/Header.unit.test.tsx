// @vitest-environment jsdom
import { MantineProvider } from "@mantine/core";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeVersionAge, type AppVersionInfo } from "../app-version.ts";
import { renderWithMantine } from "../testing/render.tsx";
import { resolveThemeVariables, theme } from "../theme.ts";
import { Header } from "./Header.tsx";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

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

  it("renders the app version as a release link and shows its age on hover", async () => {
    const user = userEvent.setup();
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const appVersion: AppVersionInfo = {
      version: "v1.0.0",
      tag: "v1.0.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.0.0",
      releasedAt: tenMinutesAgo,
      commit: "7c543c9",
      builtAt: tenMinutesAgo,
    };
    renderWithMantine(<Header status="idle" running={false} appVersion={appVersion} />);

    const link = screen.getByRole("link", { name: "v1.0.0" });
    expect(link.id).toBe("app-version");
    expect(link.getAttribute("href")).toBe(appVersion.releaseUrl);
    expect(link.getAttribute("target")).toBe("_blank");

    await user.hover(link);
    const expectedTooltip = describeVersionAge(appVersion, Date.now());
    expect(await screen.findByText(expectedTooltip)).toBeTruthy();
  });

  it("renders an update banner with release link and triggers reload", async () => {
    const user = userEvent.setup();
    const onApplyUpdate = vi.fn(() => undefined);
    const nowIso = new Date().toISOString();
    const availableUpdate: AppVersionInfo = {
      version: "v1.1.0",
      tag: "v1.1.0",
      releaseUrl: "https://github.com/Mearman/isomorphic-claude/releases/tag/v1.1.0",
      releasedAt: nowIso,
      commit: "4e25d2b",
      builtAt: nowIso,
    };
    renderWithMantine(
      <Header
        status="running"
        running
        availableUpdate={availableUpdate}
        onApplyUpdate={onApplyUpdate}
      />,
    );

    expect(document.getElementById("app-update")).not.toBeNull();
    expect(screen.getByRole("link", { name: "v1.1.0" }).getAttribute("href")).toBe(
      availableUpdate.releaseUrl,
    );

    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(onApplyUpdate).toHaveBeenCalledTimes(1);
  });

  it("renders a manual verified fallback button when fallbackVersion is provided", async () => {
    const user = userEvent.setup();
    const onSwitchVersion = vi.fn(() => undefined);
    renderWithMantine(
      <Header
        status="could not load Claude Code: extract: bad layout"
        running={false}
        fallbackVersion="2.1.332"
        onSwitchVersion={onSwitchVersion}
      />,
    );

    const button = document.getElementById("use-verified-version");
    expect(button?.textContent).toContain("Switch to verified (2.1.332)");
    if (button === null) throw new Error("missing #use-verified-version");
    await user.click(button);
    expect(onSwitchVersion).toHaveBeenCalledWith("2.1.332");
  });

  it("cycles the Mantine colour scheme across auto, light and dark via #color-scheme-toggle", async () => {
    const user = userEvent.setup();
    render(
      <MantineProvider
        theme={theme}
        cssVariablesResolver={resolveThemeVariables}
        defaultColorScheme="auto"
        withCssVariables={false}
        withGlobalClasses={false}
        env="test"
      >
        <Header status="idle" running={false} />
      </MantineProvider>,
    );

    const toggle = document.getElementById("color-scheme-toggle");
    if (toggle === null) throw new Error("missing #color-scheme-toggle");
    expect(toggle.textContent).toBe("Theme: Auto");
    expect(toggle.getAttribute("aria-label")).toBe("Theme: Auto, switch to light mode");

    await user.click(toggle);
    expect(toggle.textContent).toBe("Theme: Light");
    expect(toggle.getAttribute("aria-label")).toBe("Theme: Light, switch to dark mode");

    await user.click(toggle);
    expect(toggle.textContent).toBe("Theme: Dark");
    expect(toggle.getAttribute("aria-label")).toBe("Theme: Dark, switch to auto mode");

    await user.click(toggle);
    expect(toggle.textContent).toBe("Theme: Auto");
  });
});
