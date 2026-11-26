// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { noCredential, type Credential } from "claude-runtime/host/scenario.ts";
import { CredentialControl } from "./CredentialControl.tsx";

afterEach(cleanup);

const ignore = vi.fn<(patch: Partial<Credential>) => void>();

describe("CredentialControl", () => {
  it("shows no secret field for the gateway or for Claude Code's own sign-in", () => {
    render(<CredentialControl credential={noCredential} onChange={ignore} />);
    expect(document.getElementById("credential")).toBeNull();
    cleanup();
    render(<CredentialControl credential={{ kind: "signIn", value: "" }} onChange={ignore} />);
    expect(document.getElementById("credential")).toBeNull();
  });

  it.each([
    ["apiKey", "api key"],
    ["oauthToken", "oauth token"],
    ["authToken", "auth token"],
  ] as const)("shows a masked field labelled for %s", (kind, label) => {
    render(<CredentialControl credential={{ kind, value: "" }} onChange={ignore} />);
    const field = document.getElementById("credential");

    expect(field).toHaveProperty("type", "password");
    expect(screen.getByText(label)).toBeTruthy();
  });

  it("reports the kind picked and the secret typed as separate changes", async () => {
    const onChange = vi.fn<(patch: Partial<Credential>) => void>();
    render(<CredentialControl credential={{ kind: "apiKey", value: "" }} onChange={onChange} />);
    await userEvent.type(document.getElementById("credential") ?? document.body, "k");
    await userEvent.click(document.getElementById("credential-kind") ?? document.body);
    await userEvent.click(await screen.findByRole("option", { name: "oauthToken" }));

    expect(onChange).toHaveBeenCalledWith({ value: "k" });
    expect(onChange).toHaveBeenCalledWith({ kind: "oauthToken" });
  });
});
