// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { noCredential, type Credential } from "claude-runtime/host/scenario.ts";
import { renderWithMantine } from "../testing/render.tsx";
import { CredentialControl } from "./CredentialControl.tsx";

afterEach(cleanup);

const ignore = vi.fn<(patch: Partial<Credential>) => void>();

describe("CredentialControl", () => {
  it("shows no secret field for the gateway or for Claude Code's own sign-in", () => {
    renderWithMantine(<CredentialControl credential={noCredential} onChange={ignore} />);
    expect(document.getElementById("credential")).toBeNull();
    cleanup();
    renderWithMantine(
      <CredentialControl credential={{ kind: "signIn", value: "" }} onChange={ignore} />,
    );
    expect(document.getElementById("credential")).toBeNull();
  });

  it.each([
    ["apiKey", "api key"],
    ["oauthToken", "oauth token"],
    ["authToken", "auth token"],
  ] as const)("shows a masked field labelled for %s", (kind, label) => {
    renderWithMantine(<CredentialControl credential={{ kind, value: "" }} onChange={ignore} />);
    const field = document.getElementById("credential");

    expect(field).toHaveProperty("type", "password");
    expect(screen.getByText(label)).toBeTruthy();
  });

  it("shows human-readable labels and keeps underlying data-value attributes", async () => {
    const onChange = vi.fn<(patch: Partial<Credential>) => void>();
    renderWithMantine(
      <CredentialControl credential={{ kind: "apiKey", value: "" }} onChange={onChange} />,
    );
    const trigger = document.getElementById("credential-kind");
    expect(trigger?.textContent).toBe("API key");
    expect(trigger?.getAttribute("data-value")).toBe("apiKey");

    await userEvent.type(document.getElementById("credential") ?? document.body, "k");
    await userEvent.click(trigger ?? document.body);
    const oauthOption = await screen.findByRole("option", { name: "Setup token (OAuth)" });
    expect(oauthOption.getAttribute("data-value")).toBe("oauthToken");
    await userEvent.click(oauthOption);

    expect(onChange).toHaveBeenCalledWith({ value: "k" });
    expect(onChange).toHaveBeenCalledWith({ kind: "oauthToken" });
  });

  it("omits Local gateway when hasRelay is false unless gateway is already selected", async () => {
    const { rerender } = renderWithMantine(
      <CredentialControl
        credential={{ kind: "apiKey", value: "" }}
        hasRelay={false}
        onChange={ignore}
      />,
    );
    await userEvent.click(document.getElementById("credential-kind") ?? document.body);
    expect(screen.queryByRole("option", { name: "Local gateway" })).toBeNull();
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "API key",
      "Setup token (OAuth)",
      "Bearer token",
      "Claude sign-in (/login)",
    ]);

    rerender(<CredentialControl credential={noCredential} hasRelay={false} onChange={ignore} />);
    expect(screen.getByRole("option", { name: "Local gateway" })).toBeTruthy();
  });

  it("renders a test button and live status result without requiring the bundle", async () => {
    const onTest = vi.fn<() => void>();
    renderWithMantine(
      <CredentialControl
        credential={{ kind: "apiKey", value: "sk-ant-x" }}
        onChange={ignore}
        onTest={onTest}
        testResult={{ kind: "ok", summary: "Credential accepted (3 models)" }}
      />,
    );

    const button = document.getElementById("test-credential");
    if (button === null) throw new Error("missing #test-credential");
    await userEvent.click(button);
    expect(onTest).toHaveBeenCalledTimes(1);
    expect(document.getElementById("credential-test-result")?.textContent).toContain(
      "Credential accepted (3 models)",
    );
  });
});
