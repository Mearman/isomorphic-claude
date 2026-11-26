import { describe, expect, it } from "vitest";
import { differences, fingerprint } from "../../e2e/effect-cases/limit-fingerprint.ts";
import type { RunView } from "../../e2e/effect-cases/types.ts";

/** A turn of the CLI's own, with the system prompt, session identifier and betas given. */
function view(system: string, session: string, beta: string): RunView {
  const request: RunView["requests"][number] = {
    method: "POST",
    url: "/v1/messages",
    toolCount: 1,
    toolNames: ["Bash"],
    toolInputs: {},
    toolDescriptionLengths: { Bash: 1 },
    toolDescriptions: { Bash: "b" },
    toolOptions: { Bash: {} },
    deferredToolNames: [],
    messageCount: 1,
    shape: "user",
    messageText: "hi",
    auth: {},
    receivedAt: 0,
    headers: { "anthropic-beta": beta },
    body: { system, cacheControlCount: 0, cacheControlTtls: [] },
  };

  return {
    request,
    requests: [request],
    raw: `{"type":"system","subtype":"init","session_id":"${session}","tools":["Bash"]}\n{"type":"result","result":"ok"}`,
    status: "exit 0",
    toolResults: [],
    files: "",
  };
}

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

describe("fingerprint", () => {
  it("is the same for two runs that differ only in identifiers, hashes and dates", () => {
    const one = fingerprint(
      view(`cch=abc12; today 2026-01-01; ${FIRST}; http://127.0.0.1:41000`, FIRST, "a"),
    );
    const other = fingerprint(
      view(`cch=def34; today 2026-01-02; ${SECOND}; http://127.0.0.1:52000`, SECOND, "a"),
    );

    expect(differences(one, other)).toEqual([]);
  });

  it("names the parts on which two runs differ", () => {
    const one = fingerprint(view("prompt", FIRST, "a"));
    const other = fingerprint(view("another prompt", FIRST, "b"));

    expect(differences(one, other)).toEqual(["turn 0 header anthropic-beta", "turn 0 system"]);
  });

  it("ignores the size of a request that carries a subagent's duration, and no other", () => {
    const sized = (messageText: string, bytes: string): RunView => {
      const plain = view("prompt", FIRST, "a");
      const [turn] = plain.requests;
      if (turn === undefined) throw new Error("the view has no turn");
      const request = { ...turn, messageText, headers: { "content-length": bytes } };

      return { ...plain, requests: [request] };
    };
    const compare = (first: string, second: string): readonly string[] =>
      differences(fingerprint(sized(first, "100")), fingerprint(sized(second, "101")));

    expect(compare("<duration_ms>99</duration_ms>", "<duration_ms>100</duration_ms>")).toEqual([]);
    expect(compare("hi", "hi")).toEqual(["turn 0 header content-length"]);
  });

  it("ignores a workflow's identifiers, and no word of their length", () => {
    const results = (text: string): RunView => ({
      ...view("prompt", FIRST, "a"),
      toolResults: [{ text, isError: false }],
    });
    const compare = (first: string, second: string): readonly string[] =>
      differences(fingerprint(results(first)), fingerprint(results(second)));

    expect(
      compare("Task ID: w9h2wa40q wf_28d37a81-d54", "Task ID: wshktzdcl wf_3fe650e8-235"),
    ).toEqual([]);
    expect(compare("<task-id>wshktzdcl</task-id>", "<task-id>w9h2wa40q</task-id>")).toEqual([]);
    expect(compare("/tasks/wotrpxu61.output", "/tasks/wshktzdcl.output")).toEqual([]);
    expect(compare("wrangling", "wondering")).toEqual(["tool results"]);
  });

  it("tells a run that called another endpoint apart", () => {
    const plain = view("prompt", FIRST, "a");
    const [turn] = plain.requests;
    if (turn === undefined) throw new Error("the view has no turn");
    const listing = { ...turn, method: "GET", url: "/v1/models", toolCount: 0 };

    expect(
      differences(fingerprint(plain), fingerprint({ ...plain, requests: [listing, turn] })),
    ).toEqual(["endpoints"]);
  });

  it("tells apart runs whose tool descriptions, tool results or files differ", () => {
    const plain = view("prompt", FIRST, "a");
    const [turn] = plain.requests;
    if (turn === undefined) throw new Error("the view has no turn");
    const described = { ...turn, toolDescriptions: { Bash: "c" } };

    expect(
      differences(
        fingerprint(plain),
        fingerprint({
          ...plain,
          requests: [described],
          toolResults: [{ text: "out", isError: false }],
          files: "/work/a.txt",
        }),
      ),
    ).toEqual(["files", "tool results", "turn 0 toolDescriptions"]);
  });
});
