// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithMantine } from "../testing/render.tsx";
import { Composer } from "./Composer.tsx";

afterEach(cleanup);

function setup(running = false): {
  send: () => void;
  reset: () => void;
  draft: (value: string) => void;
} {
  const handlers = {
    send: vi.fn<() => void>(),
    reset: vi.fn<() => void>(),
    draft: vi.fn<(value: string) => void>(),
  };
  renderWithMantine(
    <Composer
      draft="hello"
      running={running}
      onDraft={handlers.draft}
      onSend={handlers.send}
      onReset={handlers.reset}
    />,
  );

  return handlers;
}

describe("Composer", () => {
  it("puts the ids the end-to-end test drives on the prompt and the buttons", () => {
    setup();

    expect(document.getElementById("prompt")?.tagName).toBe("TEXTAREA");
    expect(document.getElementById("run")?.tagName).toBe("BUTTON");
    expect(document.getElementById("reset")?.tagName).toBe("BUTTON");
  });

  it("sends on Enter", async () => {
    const { send } = setup();
    await userEvent.type(screen.getByRole("textbox"), "{Enter}");

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("adds a line on Shift+Enter and does not send", async () => {
    const { send } = setup();
    await userEvent.type(screen.getByRole("textbox"), "{Shift>}{Enter}{/Shift}");

    expect(send).not.toHaveBeenCalled();
  });

  it("sends from the Send button and starts a new chat from New chat", async () => {
    const { send, reset } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await userEvent.click(screen.getByRole("button", { name: "New chat" }));

    expect(send).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("reports what is typed", async () => {
    const { draft } = setup();
    await userEvent.type(screen.getByRole("textbox"), "!");

    expect(draft).toHaveBeenCalledWith("hello!");
  });

  it("disables Send and New chat while running, and Enter sends nothing", async () => {
    const { send } = setup(true);
    await userEvent.type(screen.getByRole("textbox"), "{Enter}");

    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "New chat" }).hasAttribute("disabled")).toBe(true);
  });

  it("wraps action controls cleanly and keeps a flex-1 min-width container around #prompt", () => {
    setup();

    const prompt = document.getElementById("prompt");
    const promptContainer = prompt?.closest(".mantine-Textarea-root")?.parentElement;
    const group = promptContainer?.parentElement;
    expect(promptContainer?.getAttribute("style")).toContain("flex: 1");
    expect(promptContainer?.getAttribute("style")).toContain("min-width: calc(15rem");
    expect(group?.className).toContain("mantine-Group-root");
    expect(group?.getAttribute("style") ?? "").not.toContain("nowrap");
  });
});
