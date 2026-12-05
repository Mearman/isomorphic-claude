// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithMantine } from "../testing/render.tsx";
import { SignInBanner } from "./SignInBanner.tsx";

afterEach(cleanup);

const URL = "https://claude.ai/oauth/authorize?code=true&client_id=test";

describe("SignInBanner", () => {
  it("opens the safe sign-in URL in a new tab with noopener,noreferrer", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      renderWithMantine(<SignInBanner url={URL} onDismiss={vi.fn<() => void>()} />);
      await userEvent.click(screen.getByRole("button", { name: "Open sign-in page" }));

      expect(openSpy).toHaveBeenCalledWith(URL, "_blank", "noopener,noreferrer");
    } finally {
      openSpy.mockRestore();
    }
  });

  it("copies the sign-in URL and invokes onDismiss", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onDismiss = vi.fn<() => void>();

    renderWithMantine(<SignInBanner url={URL} onDismiss={onDismiss} />);
    await userEvent.click(screen.getByRole("button", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledWith(URL);
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
