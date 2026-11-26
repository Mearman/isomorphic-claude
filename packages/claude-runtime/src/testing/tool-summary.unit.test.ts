import { describe, expect, it } from "vitest";
import { summariseTools } from "./tool-summary.ts";

describe("summariseTools", () => {
  it("records each named tool's inputs, description and other fields, and leaves out a tool with no name", () => {
    const summary = summariseTools([
      {
        name: "Bash",
        description: "Runs a command.",
        input_schema: { properties: { command: {}, timeout: {} } },
        eager_input_streaming: true,
      },
      { name: "Read" },
      { description: "nameless" },
    ]);

    expect(summary).toEqual({
      toolNames: ["Bash", "Read"],
      toolInputs: { Bash: ["command", "timeout"], Read: [] },
      toolDescriptionLengths: { Bash: 15, Read: 0 },
      toolDescriptions: { Bash: "Runs a command.", Read: "" },
      toolOptions: { Bash: { eager_input_streaming: true }, Read: {} },
    });
  });
});
