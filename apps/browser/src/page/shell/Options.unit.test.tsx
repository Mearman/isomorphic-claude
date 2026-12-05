// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Options } from "./Options.tsx";
import { defaultCode, defaultOptions } from "claude-runtime/host/scenario.ts";
import { memoryMachine } from "claude-runtime/host/machine.ts";
import { renderWithMantine } from "../testing/render.tsx";

afterEach(cleanup);

describe("Options", () => {
  it("shows the settings in inputs with the ids the end-to-end test drives", () => {
    renderWithMantine(
      <Options options={defaultOptions} onChange={vi.fn<(key: string, value: string) => void>()} />,
    );

    for (const [id, value] of [
      ["gateway", "18081"],
      ["model", "qwen3.8-27b"],
      ["effort", "medium"],
      ["limit", "15"],
      ["flags", ""],
    ] as const) {
      const element = document.getElementById(id);
      expect(element).toBeInstanceOf(HTMLInputElement);
      expect(element).toHaveProperty("value", value);
    }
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

  it("shows the version control in the row when given one", () => {
    renderWithMantine(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        code={{ settings: defaultCode, releases: [], onChange: vi.fn<(patch: object) => void>() }}
      />,
    );

    expect(document.getElementById("version")).not.toBeNull();
    expect(document.getElementById("registry")).not.toBeNull();
  });

  it("says the tools run in the page until a sandbox agent is chosen, then that they run on it", () => {
    const { rerender } = renderWithMantine(
      <Options
        options={defaultOptions}
        onChange={vi.fn<(key: string, value: string) => void>()}
        machine={{ settings: memoryMachine, onChange: vi.fn<(patch: object) => void>() }}
      />,
    );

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
