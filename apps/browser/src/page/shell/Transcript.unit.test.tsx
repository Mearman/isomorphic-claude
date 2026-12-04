// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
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
});
