/** Hand-written stream-json lines in the shapes the CLI writes, for the tests. */

/** Joins events into the one-object-per-line output the CLI writes. */
export function lines(...events: readonly unknown[]): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

/** The first line a run writes. */
export const init = { type: "system", subtype: "init", session_id: "sess-1" };

/** A streamed text delta. */
export function delta(text: string): unknown {
  return {
    type: "stream_event",
    session_id: "sess-1",
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  };
}

/** The start of an assistant message. */
export const messageStart = {
  type: "stream_event",
  session_id: "sess-1",
  event: { type: "message_start" },
};

/** A complete assistant message with the given content blocks. */
export function assistant(...content: readonly unknown[]): unknown {
  return { type: "assistant", session_id: "sess-1", message: { content } };
}

/** A tool call block. */
export function toolUse(id: string, name: string, input: unknown): unknown {
  return { type: "tool_use", id, name, input };
}

/** A user message answering tool calls. */
export function toolResult(id: string, content: unknown, isError = false): unknown {
  return {
    type: "user",
    session_id: "sess-1",
    message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
  };
}

/** The closing line of a successful run. */
export const done = {
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 2500,
  num_turns: 3,
  result: "ok",
  session_id: "sess-1",
};
