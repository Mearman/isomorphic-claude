/**
 * The scripted replies of the mock: what one holds, and the server-sent events that stream it in the Messages order.
 */

/** The output token count every reply reports. */
export const OUTPUT_TOKENS = 5;

/** A block of a scripted reply. */
export type ReplyBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** A scripted reply: the message id, its blocks and why it stopped. */
export interface Reply {
  id: string;
  blocks: readonly ReplyBlock[];
  stopReason: string;
  /** The `stop_details` the reply carries, as a refusal does. */
  stopDetails?: object;
  inputTokens: number;
  /** The prompt-cache read the usage reports, when the mock was given one. */
  cacheReadTokens?: number;
  /** An error that ends a streamed reply after its first event, in place of the rest. */
  streamError?: { readonly type: string; readonly message: string };
  /** Injects a damaged `content_block_delt` SSE frame ahead of the first text delta so Claude Code's stream damage check rejects the stream unless disabled. */
  damagedStreamEvent?: true;
}

/** The usage field of a prompt-cache read, or none. */
export function cacheRead(tokens: number | undefined): { cache_read_input_tokens?: number } {
  return tokens === undefined ? {} : { cache_read_input_tokens: tokens };
}

/** One server-sent event of a streamed reply. */
type StreamEvent = readonly [name: string, data: object];

/** The events of a streamed reply that holds `blocks`. */
export function streamEvents(id: string, model: string, reply: Reply): readonly StreamEvent[] {
  const { blocks, stopReason, stopDetails, inputTokens, cacheReadTokens } = reply;
  const events: StreamEvent[] = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: inputTokens, output_tokens: 1, ...cacheRead(cacheReadTokens) },
        },
      },
    ],
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        [
          "content_block_start",
          {
            type: "content_block_start",
            index,
            content_block: { type: "text", text: "" },
          },
        ],
        ...(reply.damagedStreamEvent === true && index === 0
          ? [
              [
                "content_block_delt",
                {
                  type: "content_block_delta",
                  index,
                  delta: { type: "text_delta", text: "" },
                },
              ] as const,
            ]
          : []),
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: block.text },
          },
        ],
      );
    } else if (block.type === "thinking") {
      events.push(
        [
          "content_block_start",
          {
            type: "content_block_start",
            index,
            content_block: { type: "thinking", thinking: "" },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index,
            delta: { type: "thinking_delta", thinking: block.thinking },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index,
            delta: { type: "signature_delta", signature: block.signature },
          },
        ],
      );
    } else {
      events.push(
        [
          "content_block_start",
          {
            type: "content_block_start",
            index,
            content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
          },
        ],
      );
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(
    [
      "message_delta",
      {
        type: "message_delta",
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
          ...(stopDetails === undefined ? {} : { stop_details: stopDetails }),
        },
        usage: { output_tokens: OUTPUT_TOKENS },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  );

  return events;
}
