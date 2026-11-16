// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { assistant, done, init, lines } from "./stream.fixtures.ts";

afterEach(cleanup);

/** Delivers a message as the runner frame would post it. */
function fromFrame(frame: HTMLIFrameElement, data: unknown): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));
  });
}

function status(): string | null | undefined {
  return document.getElementById("status")?.textContent;
}

describe("App", () => {
  it("starts idle with the prompt filled in and the files listed", () => {
    render(<App />);

    expect(status()).toBe("idle");
    expect(document.getElementById("files")?.textContent).toContain("/work/a.txt");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("runs a message: hands the scenario to a frame, follows its messages and ends with the exit code", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");

    expect(status()).toBe("running");
    expect(window.__SCENARIO?.args[1]).toBe("Read /work/a.txt and tell me its second line.");
    expect(document.getElementById("stop")).not.toBeNull();

    fromFrame(frame, {
      type: "progress",
      out: { stdout: lines(init, assistant({ type: "text", text: "second line" })), stderr: "" },
      files: { "/work/a.txt": "x" },
    });
    expect(document.getElementById("output")?.textContent).toContain("second line");

    fromFrame(frame, {
      type: "done",
      out: { stdout: lines(init, done), stderr: "" },
      exit: 0,
      files: { "/work/a.txt": "x" },
      errors: [],
    });
    expect(status()).toBe("exit 0");
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.getElementById("stop")).toBeNull();
  });

  it("ignores messages that are not from the frame or do not match the protocol", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("no frame");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "done", exit: 0 } }));
    });
    fromFrame(frame, { type: "nonsense" });

    expect(status()).toBe("running");
  });

  it("stops on Escape and removes the frame", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await userEvent.keyboard("{Escape}");

    expect(status()).toBe("stopped");
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByText("stopped", { selector: "div" })).toBeTruthy();
  });

  it("does not run with a gateway port out of range", async () => {
    render(<App />);
    const gateway = document.getElementById("gateway");
    if (gateway === null) throw new Error("no #gateway");
    await userEvent.clear(gateway);
    await userEvent.type(gateway, "80");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(status()).toBe("the gateway port is a number from 1024 to 65535");
    expect(document.querySelector("iframe")).toBeNull();
  });
});
