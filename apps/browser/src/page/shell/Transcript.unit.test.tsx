// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Turn } from "../state.ts";
import {
  assistant,
  delta,
  done,
  init,
  lines,
  messageStart,
  toolResult,
  toolUse,
} from "../stream.fixtures.ts";
import { renderWithMantine } from "../testing/render.tsx";
import { Transcript } from "./Transcript.tsx";

afterEach(cleanup);

function turn(stdout: string, extra: Partial<Turn> = {}): Turn {
  return { prompt: "Read it", stdout, stderr: "", stopped: false, ...extra };
}

describe("Transcript", () => {
  it("shows the prompt, the assistant text and the result line", () => {
    renderWithMantine(
      <Transcript
        running={false}
        turns={[turn(lines(init, assistant({ type: "text", text: "Hello there" }), done))]}
      />,
    );

    expect(screen.getByText("Read it")).toBeTruthy();
    expect(screen.getByText("Hello there")).toBeTruthy();
    expect(screen.getByText("done in 2.5 s, 3 turns")).toBeTruthy();
    expect(document.getElementById("output")).not.toBeNull();
  });

  it("shows a tool call as a closed card that opens to its result", async () => {
    renderWithMantine(
      <Transcript
        running={false}
        turns={[
          turn(
            lines(
              assistant(toolUse("t1", "Read", { file_path: "/work/a.txt" })),
              toolResult("t1", "alpha line"),
            ),
          ),
        ]}
      />,
    );
    const card = screen.getByRole("button", { name: /Read.*\/work\/a\.txt/ });

    expect(card.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(card);
    expect(card.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("alpha line")).toBeTruthy();
  });

  it("shows a tool call that failed with its error", async () => {
    renderWithMantine(
      <Transcript
        running={false}
        turns={[
          turn(
            lines(
              assistant(toolUse("t1", "Edit", { file_path: "/x" })),
              toolResult("t1", "no such file", true),
            ),
          ),
        ]}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /Edit/ }));

    expect(screen.getByText("no such file")).toBeTruthy();
  });

  it("shows a tool call without an answer as running", async () => {
    renderWithMantine(
      <Transcript
        running
        turns={[turn(lines(assistant(toolUse("t1", "Bash", { command: "ls" }))))]}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /Bash/ }));

    expect(screen.getByText("running")).toBeTruthy();
  });

  it("shows streamed text only while the newest turn runs", () => {
    const streaming = lines(messageStart, delta("Hel"), delta("lo"));
    const view = renderWithMantine(<Transcript running turns={[turn(streaming)]} />);
    expect(screen.getByText("Hello")).toBeTruthy();

    view.rerender(<Transcript running={false} turns={[turn(streaming)]} />);
    expect(screen.queryByText("Hello")).toBeNull();
  });

  it("shows a failed result, a stopped mark and output that is not JSON", () => {
    renderWithMantine(
      <Transcript
        running={false}
        turns={[
          turn(`crash\n${lines({ type: "result", is_error: true, result: "bad key" })}`, {
            stopped: true,
          }),
        ]}
      />,
    );

    expect(screen.getByText("crash")).toBeTruthy();
    expect(screen.getByText("failed: bad key")).toBeTruthy();
    expect(screen.getByText("stopped")).toBeTruthy();
  });

  it("renders Markdown in completed text items and live streaming partial output", () => {
    const completed = lines(
      init,
      assistant({
        type: "text",
        text: "## Summary\n\nSee **docs** and [site](https://example.com).\n\n```ts\nconst ok = true;\n```",
      }),
      done,
    );
    const streaming = lines(messageStart, delta("### Live\n\n- **item**"));
    renderWithMantine(<Transcript running turns={[turn(completed), turn(streaming)]} />);

    expect(screen.getByRole("heading", { level: 2, name: "Summary" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "site" }).getAttribute("href")).toBe(
      "https://example.com",
    );
    expect(screen.getByText("const ok = true;")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 3, name: "Live" })).toBeTruthy();
    expect(screen.getByText("item").tagName).toBe("STRONG");
  });

  it("shows empty-state onboarding with relay auth info and starter prompts when turns and banner are empty", async () => {
    const onSelectPrompt = vi.fn<(prompt: string) => void>();
    renderWithMantine(<Transcript running={false} turns={[]} onSelectPrompt={onSelectPrompt} />);

    const card = document.getElementById("empty-state");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("/login");
    expect(card?.textContent).toContain("local relay");
    expect(document.getElementById("output")?.textContent.trim()).toBe("");

    await userEvent.click(
      screen.getByRole("button", { name: "Read /work/a.txt and tell me its second line." }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Explain the files in /work" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Write a unit-tested helper in /work" }),
    );

    expect(onSelectPrompt).toHaveBeenNthCalledWith(
      1,
      "Read /work/a.txt and tell me its second line.",
    );
    expect(onSelectPrompt).toHaveBeenNthCalledWith(2, "Explain the files in /work");
    expect(onSelectPrompt).toHaveBeenNthCalledWith(3, "Write a unit-tested helper in /work");
  });

  it("shows static hosting guidance when hasRelay is false and hides empty-state when banner or turns exist", () => {
    const view = renderWithMantine(<Transcript running={false} turns={[]} hasRelay={false} />);

    const card = document.getElementById("empty-state");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Static hosting");
    expect(card?.textContent).toContain("/login");

    view.rerender(
      <Transcript running={false} turns={[]} hasRelay={false} banner={<div>Loading</div>} />,
    );
    expect(document.getElementById("empty-state")).toBeNull();
    expect(screen.getByText("Loading")).toBeTruthy();
  });
});
