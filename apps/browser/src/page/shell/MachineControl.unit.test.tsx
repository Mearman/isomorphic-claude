// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryMachine, type MachineChoice } from "claude-runtime/host/machine.ts";
import { renderWithMantine } from "../testing/render.tsx";
import { MachineControl } from "./MachineControl.tsx";

afterEach(cleanup);

const ignore = vi.fn<(patch: Partial<MachineChoice>) => void>();

describe("MachineControl", () => {
  it("shows no agent fields for the in-memory machine", () => {
    renderWithMantine(<MachineControl machine={memoryMachine} onChange={ignore} />);

    expect(document.getElementById("machine-port")).toBeNull();
    expect(document.getElementById("machine-token")).toBeNull();
  });

  it("shows the agent's port and a masked token field for a sandbox agent", () => {
    renderWithMantine(
      <MachineControl machine={{ ...memoryMachine, kind: "remote" }} onChange={ignore} />,
    );

    expect(document.getElementById("machine-storage")).toBeNull();
    expect(document.getElementById("machine-port")).toHaveProperty("type", "text");
    expect(document.getElementById("machine-token")).toHaveProperty("type", "password");
    expect(screen.getByText("agent token")).toBeTruthy();
  });

  it("shows the storage selector for the in-memory machine and reports storage changes", async () => {
    const onChange = vi.fn<(patch: Partial<MachineChoice>) => void>();
    renderWithMantine(<MachineControl machine={memoryMachine} onChange={onChange} />);

    expect(document.getElementById("machine-storage")).not.toBeNull();
    await userEvent.click(document.getElementById("machine-storage") ?? document.body);
    await userEvent.click(await screen.findByRole("option", { name: "opfs" }));

    expect(onChange).toHaveBeenCalledWith({ storage: "opfs" });
  });

  it("reports the kind picked, the port and the token typed as separate changes", async () => {
    const onChange = vi.fn<(patch: Partial<MachineChoice>) => void>();
    renderWithMantine(
      <MachineControl machine={{ ...memoryMachine, kind: "remote" }} onChange={onChange} />,
    );
    await userEvent.type(document.getElementById("machine-port") ?? document.body, "4");
    await userEvent.type(document.getElementById("machine-token") ?? document.body, "t");
    await userEvent.click(document.getElementById("machine-kind") ?? document.body);
    await userEvent.click(await screen.findByRole("option", { name: "memory" }));

    expect(onChange).toHaveBeenCalledWith({ port: "4" });
    expect(onChange).toHaveBeenCalledWith({ token: "t" });
    expect(onChange).toHaveBeenCalledWith({ kind: "memory" });
  });
});
