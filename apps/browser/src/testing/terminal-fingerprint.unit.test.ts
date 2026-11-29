import { describe, expect, it } from "vitest";
import {
  ESC,
  sequenceKinds,
  steadyScreen,
  terminalFingerprint,
} from "../../e2e/terminal-cases/fingerprint.ts";
import { differences } from "../../e2e/effect-cases/limit-fingerprint.ts";
import type { TerminalView } from "../../e2e/terminal-run.ts";

/** A terminal run's view with the given screen and terminal output. */
function view(screen: string, tty: string): TerminalView {
  return { screens: { prompt: screen }, tty, requests: [], status: "exit 0", files: "" };
}

describe("steadyScreen", () => {
  it("drops what differs between identical runs: turn times, session ids, trailing and blank rows", () => {
    expect(
      steadyScreen(
        "\n❯ hi  \n   \n\n✻ Baked for 3s · done 4:05 AM\nclaude --resume 11111111-2222-4333-8444-555555555555",
      ),
    ).toBe("❯ hi\n✻ <done>\nclaude --resume <uuid>");
  });
});

describe("steadyScreen beside the unrecognised model notice", () => {
  it("reads the same whether the notice has been drawn or not", () => {
    const notice =
      '\u26a0 Model "mock-model" isn\'t recognized \u00b7 context assumed to be 1m tokens \u00b7 update Claude Code, or\n  see https://example.test/model-config\n';

    expect(steadyScreen(`${notice}\u276f hi`)).toBe(steadyScreen("\u276f hi"));
  });

  it("keeps a different warning", () => {
    expect(steadyScreen("\u26a0 Something else is wrong\n\u276f hi")).not.toBe(
      steadyScreen("\u276f hi"),
    );
  });
});

describe("steadyScreen beside a running tool", () => {
  it("reads the same whether the blinking bullet is on or off", () => {
    expect(steadyScreen("\u25cf Running 1 shell command\u2026")).toBe(
      steadyScreen("  Running 1 shell command\u2026"),
    );
    expect(steadyScreen("\u23fa Running 1 shell command\u2026")).toBe(
      steadyScreen("  Running 1 shell command\u2026"),
    );
  });

  it("keeps the bullet of a reply", () => {
    expect(steadyScreen("\u25cf done")).not.toBe(steadyScreen("  done"));
  });
});

describe("sequenceKinds", () => {
  it("folds cursor moves, positions and colour values, and keeps modes, window commands and attributes", () => {
    const tty = ["[?1049h", "[12;3H", "[4B", "[38;5;174m", "[38;2;1;2;3m", "]0;title", "[7m"]
      .map((sequence) => `${ESC}${sequence}`)
      .join("x");

    expect(sequenceKinds(tty)).toEqual([
      "ESC[38;2m",
      "ESC[38;5m",
      "ESC[7m",
      "ESC[?1049h",
      "ESC[nB",
      "ESC[r;cH",
      "ESC]0;",
    ]);
  });
});

describe("terminalFingerprint", () => {
  it("is the same for runs that differ only in spinner colours and turn times", () => {
    const one = view("✻ Baked for 1s · done 4:05 AM", `${ESC}[38;5;180mBaking`);
    const other = view("✻ Cooked for 2s · done 4:06 AM", `${ESC}[38;5;216mBaking`);

    expect(differences(terminalFingerprint(one), terminalFingerprint(other))).toEqual([]);
  });

  it("tells apart runs that set different terminal modes or drew different screens", () => {
    const one = view("❯ a", `${ESC}[?1049h`);
    const other = view("❯ b", `${ESC}[?1000h`);

    expect(differences(terminalFingerprint(one), terminalFingerprint(other))).toEqual([
      "control sequences",
      "screen prompt",
    ]);
  });
});
