// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostState, PermissionAnswer } from "../sdk-host.ts";
import { renderWithMantine } from "../testing/render.tsx";
import { HostPanel } from "./HostPanel.tsx";

afterEach(cleanup);

const host: HostState = {
  read: 0,
  pending: [{ requestId: "r1", toolName: "Write", input: { file_path: "/work/a" } }],
  inputs: [],
  shown: ["build finished"],
  outbox: [],
  ended: false,
};

describe("HostPanel", () => {
  it("answers a waiting request as the person chooses and ends the input on request", async () => {
    const onAnswer = vi.fn<(requestId: string, answer: PermissionAnswer) => void>();
    const onEndInput = vi.fn<() => void>();
    renderWithMantine(<HostPanel host={host} onAnswer={onAnswer} onEndInput={onEndInput} />);
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    await userEvent.click(screen.getByRole("button", { name: "End input" }));

    expect(onAnswer).toHaveBeenCalledWith("r1", "deny");
    expect(onEndInput).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Write/u).textContent).toContain("/work/a");
    expect(screen.getByText("build finished")).toBeTruthy();
  });

  it("shows an MCP server's request for input and declines it on request", async () => {
    const onInput = vi.fn<(requestId: string, answer: "decline" | "cancel") => void>();
    renderWithMantine(
      <HostPanel
        host={{
          ...host,
          pending: [],
          inputs: [{ requestId: "e1", server: "probe", message: "Pick one" }],
        }}
        onAnswer={vi.fn<(requestId: string, answer: PermissionAnswer) => void>()}
        onInput={onInput}
        onEndInput={vi.fn<() => void>()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Decline" }));

    expect(screen.getByText(/probe asks: Pick one/u)).toBeTruthy();
    expect(onInput).toHaveBeenCalledWith("e1", "decline");
  });

  it("offers no end once the input has ended", () => {
    renderWithMantine(
      <HostPanel
        host={{ ...host, pending: [], ended: true }}
        onAnswer={vi.fn<(requestId: string, answer: PermissionAnswer) => void>()}
        onEndInput={vi.fn<() => void>()}
      />,
    );

    expect(screen.getByRole("button", { name: "End input" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });
});
