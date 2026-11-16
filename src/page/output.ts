import {
  assistantBlockSchema,
  sessionLineSchema,
  streamEventSchema,
  toolResultSchema,
  type StreamEvent,
} from "isomorphic-claude-code/host/protocol.ts";
import { z } from "zod";

/** Whether a tool call has an answer yet, and whether the answer was an error. */
export type ToolStatus = "pending" | "ok" | "error";

/** One thing shown in an assistant turn, in the order the CLI produced it. */
export type TranscriptItem =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly name: string;
      readonly summary: string;
      readonly status: ToolStatus;
      readonly output: string;
    };

/** The closing line of a turn: how long it took and how many turns, or why it failed. */
export interface ResultLine {
  readonly text: string;
  readonly failed: boolean;
}

/** Everything the page reads from one process's standard output. */
export interface ParsedTurn {
  readonly items: readonly TranscriptItem[];
  /** Text streamed since the last complete message, shown while the process runs. */
  readonly partial: string;
  /** Output lines that are not JSON, such as a warning or a crash. */
  readonly notes: readonly string[];
  readonly result: ResultLine | null;
}

const ARGUMENT_LIMIT = 120;
const MS_PER_SECOND = 1000;
const SUMMARY_KEYS = ["file_path", "path", "pattern", "command", "url"];
const textOnly = z.looseObject({ text: z.string() });
const recordSchema = z.record(z.string(), z.unknown());

/** Stream-json is one JSON object per line. Lines that parse and are a recognised event go in the first list, lines that are not JSON in the second. */
function readLines(stdout: string): { events: StreamEvent[]; notes: string[] } {
  const events: StreamEvent[] = [];
  const notes: string[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      notes.push(line);
      continue;
    }
    const event = streamEventSchema.safeParse(value);
    if (event.success) events.push(event.data);
  }

  return { events, notes };
}

/** The session identifier of the first line that carries one, which a later message passes to `--resume`. */
export function sessionIdOf(stdout: string): string | null {
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const found = sessionLineSchema.safeParse(value);
    if (found.success) return found.data.session_id;
  }

  return null;
}

/** A tool call's main argument on one line: the first of the path, pattern, command or URL fields it has. */
export function argSummary(input: unknown): string {
  const fields = recordSchema.safeParse(input);
  if (!fields.success) return "";
  for (const key of SUMMARY_KEYS) {
    const value = fields.data[key];
    if (value === undefined || value === null) continue;
    const text = typeof value === "string" ? value : JSON.stringify(value);

    return text.replace(/\s+/g, " ").slice(0, ARGUMENT_LIMIT);
  }

  return "";
}

/** A value as JSON, or nothing for a value JSON cannot hold, such as `undefined`. */
function toJson(value: unknown): string {
  const json: string | undefined = JSON.stringify(value);

  return typeof json === "string" ? json : "";
}

/** The text of a tool result or a failure: a string as it is, a list of blocks by their text, anything else as JSON. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block: unknown) => {
        const text = textOnly.safeParse(block);

        return text.success ? text.data.text : toJson(block);
      })
      .join("\n");
  }

  return toJson(content);
}

/** The items one assistant message adds: its text, and its tool calls each with the answer found so far. */
function assistantItems(
  content: readonly unknown[],
  answers: ReadonlyMap<string, z.infer<typeof toolResultSchema>>,
): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const raw of content) {
    const block = assistantBlockSchema.safeParse(raw);
    if (!block.success) continue;
    if (block.data.type === "text") {
      if (block.data.text.trim() !== "") items.push({ kind: "text", text: block.data.text.trim() });
      continue;
    }
    const answer = answers.get(block.data.id);
    items.push({
      kind: "tool",
      id: block.data.id,
      name: block.data.name,
      summary: argSummary(block.data.input),
      status: answer === undefined ? "pending" : answer.is_error === true ? "error" : "ok",
      output: answer === undefined ? "running" : resultText(answer.content),
    });
  }

  return items;
}

/** The closing line a result event gives. */
function resultLine(event: Extract<StreamEvent, { type: "result" }>): ResultLine {
  if (event.is_error === true) {
    return { failed: true, text: `failed: ${resultText(event.result ?? event.subtype)}` };
  }
  const seconds = ((event.duration_ms ?? 0) / MS_PER_SECOND).toFixed(1);

  return { failed: false, text: `done in ${seconds} s, ${String(event.num_turns ?? "?")} turns` };
}

/** Turns one process's standard output into the items the transcript shows. */
export function parseOutput(stdout: string): ParsedTurn {
  const { events, notes } = readLines(stdout);
  const answers = new Map<string, z.infer<typeof toolResultSchema>>();
  for (const event of events) {
    if (event.type !== "user" || typeof event.message.content === "string") continue;
    for (const block of event.message.content) {
      const answer = toolResultSchema.safeParse(block);
      if (answer.success) answers.set(answer.data.tool_use_id, answer.data);
    }
  }
  const items: TranscriptItem[] = [];
  let partial = "";
  let result: ResultLine | null = null;
  for (const event of events) {
    if (event.type === "stream_event") {
      if (event.event.type === "message_start") partial = "";
      else if (
        event.event.type === "content_block_delta" &&
        event.event.delta?.type === "text_delta"
      ) {
        partial += event.event.delta.text ?? "";
      }
    } else if (event.type === "assistant") {
      partial = "";
      items.push(...assistantItems(event.message.content, answers));
    } else if (event.type === "result") {
      result = resultLine(event);
    }
  }

  return { items, partial: partial.trim(), notes, result };
}
