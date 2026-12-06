// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Options } from "./Options.tsx";
import { defaultCode, defaultOptions, noCredential } from "claude-runtime/host/scenario.ts";
import { memoryMachine } from "claude-runtime/host/machine.ts";
import { renderWithMantine } from "../testing/render.tsx";

afterEach(cleanup);

describe("Options", () => {
  it("shows primary settings with collapsed advanced options by default and offers #model-presets", () => {
    renderWithMantine(
      <Options options={defaultOptions} onChange={vi.fn<(key: string, value: string) => void>()} />,
    );

    const gateway = document.getElementById("gateway");
    const model = document.getElementById("model");
    expect(gateway).toBeInstanceOf(HTMLInputElement);
    expect(gateway).toHaveProperty("value", "18081");
    expect(model).toBeInstanceOf(HTMLInputElement);
    expect(model).toHaveProperty("value", "qwen3.8-27b");
    expect(model?.getAttribute("list")).toBe("model-presets");

    const datalist = document.getElementById("model-presets");
    expect(datalist).toBeInstanceOf(HTMLDataListElement);
    const presetValues = [...(datalist?.querySelectorAll("option") ?? [])].map((opt) => opt.value);
    expect(presetValues).toEqual([
      "sonnet",
      "haiku",
      "opus",
      "claude-sonnet-4-6",
      "claude-opus-4-6",
      "claude-haiku-4-5-20251001",
    ]);

    const toggle = document.getElementById("toggle-advanced");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.getAttribute("aria-controls")).toBe("advanced-options");
    expect(document.getElementById("advanced-options")?.style.display).toBe("none");
  });

  it("expands #advanced-options via #toggle-advanced to reveal advanced controls", async () => {
    const onRelayUrlChange = vi.fn<(value: string) => void>();
    renderWithMantine(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        relayUrl=""
        onRelayUrlChange={onRelayUrlChange}
        code={{
          settings: defaultCode,
          releases: [],
          error: "network error",
          onChange: vi.fn<(patch: object) => void>(),
        }}
        advancedToggles={<span id="custom-toggle">Extra toggle</span>}
      />,
    );

    const toggle = document.getElementById("toggle-advanced");
    if (toggle === null) throw new Error("missing #toggle-advanced");
    expect(document.getElementById("advanced-options")?.style.display).toBe("none");
    expect(screen.queryByRole("textbox", { name: "effort" })).toBeNull();

    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("advanced-options")?.style.display).not.toBe("none");
    expect(screen.getByRole("textbox", { name: "effort" })).toBeTruthy();

    for (const [id, value] of [
      ["effort", "medium"],
      ["limit", "15"],
      ["flags", ""],
      ["env", ""],
      ["relay-url", ""],
      ["registry", "https://registry.npmjs.org"],
    ] as const) {
      const element = document.getElementById(id);
      expect(element).not.toBeNull();
      expect(element).toHaveProperty("value", value);
    }
    expect(document.getElementById("platform")?.textContent).toContain("linux-x64");
    expect(document.getElementById("releases-error")?.textContent).toContain("network error");
    expect(document.getElementById("custom-toggle")).not.toBeNull();

    await userEvent.type(screen.getByLabelText("relay url"), "h");
    expect(onRelayUrlChange).toHaveBeenCalledWith("h");
  });

  it("auto-opens #advanced-options and displays a count badge when any advanced setting is non-default", () => {
    renderWithMantine(
      <Options
        options={{ ...defaultOptions, effort: "high", flags: "--max-turns 3" }}
        relayUrl="https://relay.example"
        onChange={vi.fn<(key: string, value: string) => void>()}
      />,
    );

    const toggle = document.getElementById("toggle-advanced");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(toggle?.textContent).toContain("3");
    expect(document.getElementById("advanced-options")?.style.display).not.toBe("none");
    expect(screen.getByLabelText("effort")).toHaveProperty("value", "high");
    expect(screen.getByLabelText("relay url")).toHaveProperty("value", "https://relay.example");
  });

  it("shows #gateway only when credential is omitted or uses the gateway", () => {
    const { rerender } = renderWithMantine(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        credential={{ settings: noCredential, onChange: vi.fn<(patch: object) => void>() }}
      />,
    );
    expect(document.getElementById("gateway")).not.toBeNull();

    rerender(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        credential={{
          settings: { kind: "apiKey", value: "sk-ant-x" },
          onChange: vi.fn<(patch: object) => void>(),
        }}
      />,
    );
    expect(document.getElementById("gateway")).toBeNull();
  });

  it("reports an edited setting by its key", async () => {
    const onChange = vi.fn<(key: string, value: string) => void>();
    renderWithMantine(<Options options={{ ...defaultOptions, gateway: "" }} onChange={onChange} />);
    const gateway = document.getElementById("gateway");
    if (gateway === null) throw new Error("no #gateway");
    await userEvent.type(gateway, "9");

    expect(onChange).toHaveBeenCalledWith("gateway", "9");
  });

  it("has no version control unless it is given one", () => {
    renderWithMantine(
      <Options options={defaultOptions} onChange={vi.fn<(key: string, value: string) => void>()} />,
    );

    expect(document.getElementById("version")).toBeNull();
  });

  it("shows VersionControl inline with cache props and puts registry/platform in advanced options", async () => {
    const onClear = vi.fn<() => void>();
    renderWithMantine(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        code={{ settings: defaultCode, releases: [], onChange: vi.fn<(patch: object) => void>() }}
        cache={{
          summary: { totalBytes: 120_000_000, downloadCount: 1, bundleCount: 1 },
          onClear,
        }}
      />,
    );

    expect(document.getElementById("version")).not.toBeNull();
    expect(document.getElementById("version-cache")?.textContent).toBe("Cache: 120.0 MB");
    const clearButton = document.getElementById("clear-cache");
    if (clearButton === null) throw new Error("missing #clear-cache");
    await userEvent.click(clearButton);
    expect(onClear).toHaveBeenCalledTimes(1);

    expect(document.getElementById("advanced-options")?.style.display).toBe("none");
    expect(screen.queryByRole("textbox", { name: "registry" })).toBeNull();
    await userEvent.click(document.getElementById("toggle-advanced") ?? document.body);
    expect(screen.getByRole("textbox", { name: "registry" })).not.toBeNull();
    expect(screen.getByRole("button", { name: /platform/ })).not.toBeNull();
  });

  it("says the tools run in the page until a sandbox agent is chosen, then that they run on it", async () => {
    const { rerender } = renderWithMantine(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        machine={{ settings: memoryMachine, onChange: vi.fn<(patch: object) => void>() }}
      />,
    );

    await userEvent.click(document.getElementById("toggle-advanced") ?? document.body);
    expect(document.getElementById("machine-note")?.textContent).toContain("No real shell");
    expect(document.getElementById("machine-port")).toBeNull();
    rerender(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        machine={{
          settings: { ...memoryMachine, kind: "remote" },
          onChange: vi.fn<(patch: object) => void>(),
        }}
      />,
    );

    expect(document.getElementById("machine-note")?.textContent).toContain("sandbox agent");
    expect(document.getElementById("machine-port")).not.toBeNull();
  });

  it("threads credential testing state and result to CredentialControl", async () => {
    const onTest = vi.fn<() => void>();
    renderWithMantine(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        credential={{
          settings: { kind: "apiKey", value: "sk-ant-x" },
          onChange: vi.fn<(patch: object) => void>(),
          onTest,
          testResult: { kind: "ok", summary: "Credential accepted (2 models)" },
        }}
      />,
    );

    const button = document.getElementById("test-credential");
    if (button === null) throw new Error("missing #test-credential");
    await userEvent.click(button);
    expect(onTest).toHaveBeenCalledTimes(1);
    expect(document.getElementById("credential-test-result")?.textContent).toContain(
      "Credential accepted (2 models)",
    );
  });

  it("explains the OAuth CORS constraint in #machine-note when signIn is chosen on static hosting", () => {
    renderWithMantine(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        hasRelay={false}
        credential={{
          settings: { kind: "signIn", value: "" },
          onChange: vi.fn<(patch: object) => void>(),
        }}
      />,
    );

    expect(document.getElementById("machine-note")?.textContent).toContain("/login");
    expect(document.getElementById("machine-note")?.textContent).toContain("local page server");
  });
});
