import { initMessage, type RunView } from "./types.ts";

/** Parts of a run's text that differ between two identical runs: identifiers, the billing header's content hash, dates and times, the port of the mock a case starts for itself, the names of saved tool output, subagent and workflow identifiers and how long a subagent took. */
const VOLATILE: readonly (readonly [pattern: RegExp, stand: string])[] = [
  [/127\.0\.0\.1:\d+/gu, "127.0.0.1:<port>"],
  [/\/tool-results\/[A-Za-z0-9]+/gu, "/tool-results/<id>"],
  [/\ba[0-9a-f]{16}\b/gu, "<agent id>"],
  [/\bwf_[0-9a-f]{8}-[0-9a-f]{3}\b/gu, "<workflow run id>"],
  // A workflow's task id, where the CLI names it as one: a w and eight random letters or digits, which can be letters alone, so only its place tells it from a word.
  [/(?<=Task ID: |<task-id>|\/tasks\/)w[a-z0-9]{8}\b/gu, "<workflow task id>"],
  [/<duration_ms>\d+<\/duration_ms>/gu, "<duration_ms><ms></duration_ms>"],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<uuid>"],
  [/\bcch=[0-9a-f]+/giu, "cch=<hash>"],
  [/\b(msg|toolu|req)_[A-Za-z0-9_]+/gu, "$1_<id>"],
  [/\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z?)?/gu, "<date>"],
];

/** A part whose length differs between identical runs, so the size of a request that carries one differs too: how long a subagent took. */
const VARIABLE_LENGTH = /<duration_ms>\d+<\/duration_ms>/u;

/** Request headers whose numbers are how long something took, which differ between identical runs: the earlier tools' durations. */
const TIMED_HEADERS: ReadonlySet<string> = new Set(["x-claude-code-prev-tool-durations"]);

/** The prefixes of the plugin listings and marketplace downloads the CLI fetches in the background, which a short run may end before it has: whether one shows in a run's calls says how long the run lasted, not what a setting did. */
const BACKGROUND_FETCHES: readonly string[] = [
  "/api/directory/plugins",
  "/claude-code-releases/plugins/",
];

/** Whether a request is one of the CLI's background plugin fetches, which two identical runs do not both make. */
export function isBackgroundFetch(url: string): boolean {
  return BACKGROUND_FETCHES.some((prefix) => url.startsWith(prefix));
}

/** The init line's fields that name one run rather than what the CLI started with. */
const RUN_FIELDS: ReadonlySet<string> = new Set(["session_id", "uuid"]);

/** The text with every volatile part replaced, so two runs that did the same thing read the same. */
function steady(text: string): string {
  return VOLATILE.reduce((all, [pattern, stand]) => all.replace(pattern, stand), text);
}

/** The subtypes of the run's `system` stream lines, in order, with each `session_state_changed` line's state: what a run reports of itself between its turns. */
function systemSubtypes(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => line.startsWith('{"type":"system"'))
    .map((line) => {
      const subtype = /"subtype":"([^"]+)"/u.exec(line)?.[1] ?? "";
      const state = /"state":"([^"]+)"/u.exec(line)?.[1];

      return state === undefined ? subtype : `${subtype} ${state}`;
    })
    .join(", ");
}

/** The text of the run's final `result` line, or an empty string. */
function replyOf(raw: string): string {
  return raw.split("\n").find((line) => line.startsWith('{"type":"result"')) === undefined
    ? ""
    : (/"result":"((?:[^"\\]|\\.)*)"/u.exec(raw)?.[1] ?? "");
}

/**
 * Everything a run shows that a flag or variable could change, as named texts: the status, what each of the CLI's own turns asked the model for and with which headers, which endpoints it called, what its init line listed, what its scripted tool calls returned, the files it left and what it answered; with `stream`, also the system messages it reported between turns.
 * Parts that differ between identical runs are replaced, so two fingerprints differ only when the runs did different things.
 */
export function fingerprint(
  view: Readonly<RunView>,
  { stream = false }: Readonly<{ stream?: boolean }> = {},
): Readonly<Record<string, string>> {
  const turns = view.requests.filter(
    (request) => request.toolCount > 0 && request.url.startsWith("/v1/messages"),
  );
  const endpoints = [
    ...new Set(
      view.requests
        .filter(({ url }) => !isBackgroundFetch(url))
        .map(({ method, url }) => `${method} ${url}`),
    ),
  ].sort();
  const init = Object.entries(initMessage(view.raw) ?? {}).filter(([key]) => !RUN_FIELDS.has(key));
  const perTurn = turns.flatMap((request, turn) => {
    // The size of the body catches a change no other part holds, but says nothing of a request that carries a part of varying length, or of a compressed body, whose size follows the identifiers in it.
    const sized =
      !VARIABLE_LENGTH.test(request.messageText) &&
      request.headers["content-encoding"] === undefined;
    const headers = Object.entries(request.headers)
      .filter(([name]) => sized || name !== "content-length")
      .map(
        ([name, value]) =>
          [name, TIMED_HEADERS.has(name) ? value.replace(/\d+/gu, "<ms>") : value] as const,
      );
    const parts: Readonly<Record<string, unknown>> = {
      ...request.body,
      toolNames: request.toolNames,
      toolInputs: request.toolInputs,
      toolDescriptions: request.toolDescriptions,
      toolOptions: request.toolOptions,
      deferredToolNames: request.deferredToolNames,
      messageText: request.messageText,
      headerNames: Object.keys(request.headers).sort(),
      ...Object.fromEntries(headers.map(([name, value]) => [`header ${name}`, value])),
    };

    return Object.entries(parts).map(
      ([key, value]) =>
        [`turn ${String(turn)} ${key}`, steady(JSON.stringify(value ?? null))] as const,
    );
  });

  return Object.fromEntries([
    ["status", steady(view.status)],
    ["endpoints", steady(endpoints.join(", "))],
    ["reply", steady(replyOf(view.raw))],
    ["tool results", steady(JSON.stringify(view.toolResults))],
    ["files", steady(view.files)],
    ...(stream ? [["system messages", systemSubtypes(view.raw)] as const] : []),
    ...init.map(([key, value]) => [`init ${key}`, steady(JSON.stringify(value ?? null))] as const),
    ...perTurn,
  ]);
}

/** The names of the parts on which two fingerprints differ, in order; empty when the runs showed the same. */
export function differences(
  without: Readonly<Record<string, string>>,
  given: Readonly<Record<string, string>>,
): readonly string[] {
  return [...new Set([...Object.keys(without), ...Object.keys(given)])]
    .filter((key) => without[key] !== given[key])
    .sort();
}
