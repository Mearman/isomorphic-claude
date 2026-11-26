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
