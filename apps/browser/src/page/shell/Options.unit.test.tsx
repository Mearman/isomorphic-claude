// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Options } from "./Options.tsx";
import { defaultCode, defaultOptions } from "claude-runtime/host/scenario.ts";
import { memoryMachine } from "claude-runtime/host/machine.ts";

afterEach(cleanup);

describe("Options", () => {
  it("shows the settings in inputs with the ids the end-to-end test drives", () => {
    render(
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
    render(<Options options={{ ...defaultOptions, gateway: "" }} onChange={onChange} />);
    const gateway = document.getElementById("gateway");
    if (gateway === null) throw new Error("no #gateway");
    await userEvent.type(gateway, "9");

    expect(onChange).toHaveBeenCalledWith("gateway", "9");
  });

  it("has no version control unless it is given one", () => {
    render(
      <Options options={defaultOptions} onChange={vi.fn<(key: string, value: string) => void>()} />,
    );

    expect(document.getElementById("version")).toBeNull();
  });

  it("shows the version control in the row when given one", () => {
    render(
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
    const { rerender } = render(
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
});
