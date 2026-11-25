import { initMessage, type RunView } from "./types.ts";

/** Parts of a run's text that differ between two identical runs: identifiers, the billing header's content hash, and dates and times. */
const VOLATILE: readonly (readonly [pattern: RegExp, stand: string])[] = [
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<uuid>"],
  [/\bcch=[0-9a-f]+/giu, "cch=<hash>"],
  [/\b(msg|toolu|req)_[A-Za-z0-9_]+/gu, "$1_<id>"],
  [/\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z?)?/gu, "<date>"],
];

/** The init line's fields that name one run rather than what the CLI started with. */
const RUN_FIELDS: ReadonlySet<string> = new Set(["session_id", "uuid"]);

/** The text with every volatile part replaced, so two runs that did the same thing read the same. */
function steady(text: string): string {
  return VOLATILE.reduce((all, [pattern, stand]) => all.replace(pattern, stand), text);
}

/** The text of the run's final `result` line, or an empty string. */
function replyOf(raw: string): string {
  return raw.split("\n").find((line) => line.startsWith('{"type":"result"')) === undefined
    ? ""
    : (/"result":"((?:[^"\\]|\\.)*)"/u.exec(raw)?.[1] ?? "");
}

/**
 * Everything a run shows that a flag or variable could change, as named texts: the status, what each of the CLI's own turns asked the model for, which endpoints it called, what its init line listed and what it answered.
 * Parts that differ between identical runs are replaced, so two fingerprints differ only when the runs did different things.
 */
export function fingerprint(view: Readonly<RunView>): Readonly<Record<string, string>> {
  const turns = view.requests.filter(
    (request) => request.toolCount > 0 && request.url.startsWith("/v1/messages"),
  );
  const endpoints = [...new Set(view.requests.map(({ method, url }) => `${method} ${url}`))].sort();
  const init = Object.entries(initMessage(view.raw) ?? {}).filter(([key]) => !RUN_FIELDS.has(key));
  const perTurn = turns.flatMap((request, turn) => {
    const parts: Readonly<Record<string, unknown>> = {
      ...request.body,
      toolNames: request.toolNames,
      toolDescriptionLengths: request.toolDescriptionLengths,
      deferredToolNames: request.deferredToolNames,
      messageText: request.messageText,
      headerNames: Object.keys(request.headers).sort(),
      beta: request.headers["anthropic-beta"],
      userAgent: request.headers["user-agent"],
    };

    return Object.entries(parts).map(
      ([key, value]) =>
        [`turn ${String(turn)} ${key}`, steady(JSON.stringify(value ?? null))] as const,
    );
  });

  return Object.fromEntries([
    ["status", view.status],
    ["endpoints", steady(endpoints.join(", "))],
    ["reply", steady(replyOf(view.raw))],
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
