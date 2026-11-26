import http from "node:http";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { crc32 } from "node:zlib";
import { call } from "./http-client.ts";
import { startMockMessages } from "./mock-server.ts";
import type { MockMessages } from "./mock-server.ts";

const started: MockMessages[] = [];

/** Starts a mock that is closed after the test. */
async function mock(options: Parameters<typeof startMockMessages>[0]): Promise<MockMessages> {
  const running = await startMockMessages(options);
  started.push(running);

  return running;
}

const CLOSE_GRACE_MS = 50;

const TOOLS = [{ name: "Read" }];

/** A Messages request body. */
function body(messages: readonly unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ model: "m", messages, tools: TOOLS, ...extra });
}

/** Sends a Messages request and returns the parsed JSON message. */
async function ask(port: number, messages: readonly unknown[]): Promise<Record<string, unknown>> {
  const answer = await call({ port, path: "/v1/messages", method: "POST", body: body(messages) });
  expect(answer.status).toBe(200);
  const parsed: unknown = JSON.parse(answer.body);
  if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");

  return Object.fromEntries(Object.entries(parsed));
}

/** A user turn followed by `count` assistant tool calls and their results. */
function conversation(count: number): unknown[] {
  const messages: unknown[] = [{ role: "user", content: "go" }];
  for (let index = 0; index < count; index += 1) {
    messages.push(
      {
        role: "assistant",
        content: [{ type: "tool_use", id: `t${String(index)}`, name: "X", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `t${String(index)}`, content: "r" }],
      },
    );
  }

  return messages;
}

afterEach(async () => {
  await Promise.all(started.splice(0).map(async (running) => running.close()));
});

describe("startMockMessages", () => {
  it("answers scripted-reply-ok when tools are present in the text script, and x without tools", async () => {
    const { port } = await mock({ script: "text" });
    expect((await ask(port, conversation(2)))["content"]).toEqual([
      { type: "text", text: "scripted-reply-ok" },
    ]);
    const plain = await call({
      port,
      path: "/v1/messages",
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect(JSON.parse(plain.body)).toMatchObject({ content: [{ type: "text", text: "x" }] });
  });

  it("walks Read, Edit, Grep and Bash over the work files, then answers scripted-tools-done", async () => {
    const { port } = await mock({ script: "tools" });
    const messages = await Promise.all(
      [0, 1, 2, 3, 4].map(async (done) => ask(port, conversation(done))),
    );
    expect(messages.map((message) => message["stop_reason"])).toEqual([
      "tool_use",
      "tool_use",
      "tool_use",
      "tool_use",
      "end_turn",
    ]);
    const blocks = messages.map((message) => message["content"]);
    expect(blocks).toEqual([
      [{ type: "tool_use", id: "toolu_mock0", name: "Read", input: { file_path: "/work/a.txt" } }],
      [
        {
          type: "tool_use",
          id: "toolu_mock1",
          name: "Edit",
          input: { file_path: "/work/a.txt", old_string: "alpha", new_string: "omega" },
        },
      ],
      [
        {
          type: "tool_use",
          id: "toolu_mock2",
          name: "Grep",
          input: { pattern: "omega", path: "/work", output_mode: "content" },
        },
      ],
      [
        {
          type: "tool_use",
          id: "toolu_mock3",
          name: "Bash",
          input: { command: "echo shim-ok > /work/b.txt", description: "write b.txt" },
        },
      ],
      [{ type: "text", text: "scripted-tools-done" }],
    ]);
  });

  it("follows a plan that reads the results so far, and ends it with scripted-tools-done", async () => {
    const seen: string[][] = [];
    const { port } = await mock({
      script: "tools",
      plan: (context) => {
        seen.push(context.results.map((result) => result.text));

        return context.results.length < 2
          ? { tool: "Bash", input: { command: `step ${String(context.results.length)}` } }
          : undefined;
      },
    });
    const first = await ask(port, conversation(0));
    const second = await ask(port, conversation(1));
    const third = await ask(port, conversation(2));

    expect(JSON.stringify(first["content"])).toContain("step 0");
    expect(JSON.stringify(second["content"])).toContain("step 1");
    expect(third["content"]).toEqual([{ type: "text", text: "scripted-tools-done" }]);
    expect(seen).toEqual([[], ["r"], ["r", "r"]]);
  });

  it("records the names of the tools offered and the deferred ones the conversation lists", async () => {
    const { port, requests, toolResults } = await mock({ script: "text" });
    await call({
      port,
      path: "/v1/messages",
      method: "POST",
      body: JSON.stringify({
        tools: [{ name: "Read" }, { name: "Bash" }],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "The following deferred tools are now available via ToolSearch. Use it:\nCronCreate\nWebFetch\n\nAvailable agent types:\n- x",
              },
              { type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "whole" }] },
            ],
          },
        ],
      }),
    });

    expect(requests.at(-1)).toMatchObject({
      toolNames: ["Read", "Bash"],
      deferredToolNames: ["CronCreate", "WebFetch"],
    });
    expect(toolResults()).toEqual([{ text: "whole", isError: false }]);
  });

  it("records the input properties each offered tool declares", async () => {
    const { port, requests } = await mock({ script: "text" });
    await call({
      port,
      path: "/v1/messages",
      method: "POST",
      body: JSON.stringify({
        tools: [
          { name: "Agent", input_schema: { properties: { prompt: {}, run_in_background: {} } } },
          { name: "Plain" },
        ],
        messages: [{ role: "user", content: "x" }],
      }),
    });

    expect(requests.at(-1)?.toolInputs).toEqual({
      Agent: ["prompt", "run_in_background"],
      Plain: [],
    });
  });

  it("records the ttl of every cache_control marker, in order", async () => {
    const { port, requests } = await mock({ script: "text" });
    await call({
      port,
      path: "/v1/messages",
      method: "POST",
      body: JSON.stringify({
        system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "a", cache_control: { type: "ephemeral" } },
              { type: "text", text: "b", cache_control: { type: "ephemeral", ttl: "5m" } },
            ],
          },
        ],
      }),
    });

    expect(requests.at(-1)?.body.cacheControlTtls).toEqual(["1h", "5m"]);
    expect(requests.at(-1)?.body.cacheControlCount).toBe(3);
  });

  it("reports the input token count it was given as the usage of every reply", async () => {
    const { port } = await mock({ script: "text", inputTokens: 123_456 });
    const message = await ask(port, conversation(0));
    const usage = message["usage"];

    expect(
      typeof usage === "object" && usage !== null ? Reflect.get(usage, "input_tokens") : undefined,
    ).toBe(123_456);
  });

  it("reports the prompt-cache read it was given in every reply's usage, and none when not given one", async () => {
    const usageOf = async (options: Parameters<typeof mock>[0]): Promise<unknown> => {
      const { port } = await mock(options);
      const usage = (await ask(port, conversation(0)))["usage"];

      return typeof usage === "object" && usage !== null
        ? Reflect.get(usage, "cache_read_input_tokens")
        : "no usage";
    };

    expect(await usageOf({ script: "text", cacheReadTokens: 4_321 })).toBe(4_321);
    expect(await usageOf({ script: "text" })).toBeUndefined();
  });

  it("answers a Bedrock streaming request in AWS event-stream framing when asked to", async () => {
    const { port } = await mock({ script: "text", bedrockStream: "eventstream" });
    const reply = await fetch(
      `http://127.0.0.1:${String(port)}/model/some.model/invoke-with-response-stream`,
      {
        method: "POST",
        body: JSON.stringify({ anthropic_version: "bedrock-2023-05-31", messages: [] }),
      },
    );
    const bytes = Buffer.from(await reply.arrayBuffer());
    const types: string[] = [];
    for (let at = 0; at < bytes.length;) {
      const total = bytes.readUInt32BE(at);
      const headers = bytes.readUInt32BE(at + 4);
      expect(bytes.readUInt32BE(at + 8)).toBe(crc32(bytes.subarray(at, at + 8)));
      expect(bytes.readUInt32BE(at + total - 4)).toBe(crc32(bytes.subarray(at, at + total - 4)));
      const payload: unknown = JSON.parse(
        bytes.subarray(at + 12 + headers, at + total - 4).toString(),
      );
      const encoded: unknown =
        typeof payload === "object" && payload !== null ? Reflect.get(payload, "bytes") : undefined;
      const event: unknown = JSON.parse(Buffer.from(String(encoded), "base64").toString());
      types.push(
        String(
          typeof event === "object" && event !== null ? Reflect.get(event, "type") : undefined,
        ),
      );
      at += total;
    }

    expect(reply.headers.get("content-type")).toBe("application/vnd.amazon.eventstream");
    expect(types[0]).toBe("message_start");
    expect(types.at(-1)).toBe("message_stop");
  });

  it("leaves the content type off an event-stream reply when asked to", async () => {
    const { port } = await mock({ script: "text", bedrockStream: "untyped" });
    const reply = await fetch(
      `http://127.0.0.1:${String(port)}/model/some.model/invoke-with-response-stream`,
      { method: "POST", body: "{}" },
    );

    expect(reply.headers.get("content-type")).toBeNull();
    expect((await reply.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("reports the length of each offered tool's description", async () => {
    const { port, requests } = await mock({ script: "text" });
    await call({
      port,
      path: "/v1/messages",
      method: "POST",
      body: JSON.stringify({
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "Probe", description: "twelve chars", input_schema: { type: "object" } }],
      }),
    });

    expect(requests.at(-1)?.toolDescriptionLengths).toEqual({ Probe: 12 });
  });

  it("serves an MCP server over HTTP when given tools", async () => {
    const { port } = await mock({
      script: "text",
      mcp: { tools: [{ name: "echo", description: "Echoes.", output: "echoed" }] },
    });
    const rpc = async (payload: object): Promise<Record<string, unknown>> => {
      const reply = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
      });
      const text = await reply.text();

      return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
    };
    const init = await rpc({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    const listed = await rpc({ id: 2, method: "tools/list" });
    const called = await rpc({ id: 3, method: "tools/call", params: { name: "echo" } });

    expect(JSON.stringify(init)).toContain("2025-03-26");
    expect(JSON.stringify(listed)).toContain('"name":"echo"');
    expect(JSON.stringify(called)).toContain("echoed");
    expect(await rpc({ method: "notifications/initialized" })).toEqual({});
  });

  it("asks the client for input during an eliciting tool's call and returns the call's result once answered", async () => {
    const { port } = await mock({
      script: "text",
      mcp: { tools: [{ name: "ask", description: "Asks.", output: "asked", elicit: "Pick one" }] },
    });
    const url = `http://127.0.0.1:${String(port)}/mcp`;
    const calling = await fetch(url, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "ask" },
      }),
    });
    const reader = calling.body?.getReader();
    const first = new TextDecoder().decode((await reader?.read())?.value);
    expect(calling.headers.get("content-type")).toBe("text/event-stream");
    expect(first).toContain('"method":"elicitation/create"');
    expect(first).toContain('"id":"elicit-7"');
    const answered = await fetch(url, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "elicit-7",
        result: { action: "accept", content: { choice: "two" } },
      }),
    });
    expect(answered.status).toBe(202);
    const rest = new TextDecoder().decode((await reader?.read())?.value);
    expect(rest).toContain('"id":7');
    expect(rest).toContain('asked: {\\"action\\":\\"accept\\"');
  });

  it("leaves /mcp unanswered as an MCP server unless given tools", async () => {
    const { port } = await mock({ script: "text" });
    const reply = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
      method: "POST",
      body: "{}",
    });

    expect(await reply.json()).toEqual({});
  });

  it("answers a Vertex request by the model and streaming mode its path names", async () => {
    const { port } = await mock({ script: "text" });
    const base = `http://127.0.0.1:${String(port)}/projects/p/locations/l/publishers/anthropic/models/some-model`;
    const streamed = await fetch(`${base}:streamRawPredict`, { method: "POST", body: "{}" });
    const plain = await fetch(`${base}:rawPredict`, { method: "POST", body: "{}" });

    expect(streamed.headers.get("content-type")).toBe("text/event-stream");
    expect(await streamed.text()).toContain("message_start");
    expect(plain.headers.get("content-type")).toBe("application/json");
    expect(JSON.stringify(await plain.json())).toContain('"model":"some-model"');
  });

  it("serves a ZIP of the given files as the plugin archive", async () => {
    const { port } = await mock({
      script: "text",
      pluginZip: { "a/b.txt": "hello", "c.txt": "world" },
    });
    const reply = await fetch(`http://127.0.0.1:${String(port)}/plugin.zip`);
    const bytes = Buffer.from(await reply.arrayBuffer());
    const names: string[] = [];
    // The central directory lists every entry: read each record's name.
    for (
      let at = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      at >= 0 && at < bytes.length;
    ) {
      const nameLength = bytes.readUInt16LE(at + 28);
      names.push(bytes.subarray(at + 46, at + 46 + nameLength).toString());
      at += 46 + nameLength;
      if (bytes.readUInt32LE(at) !== 0x02014b50) break;
    }

    expect(reply.headers.get("content-type")).toBe("application/zip");
    expect(names).toEqual(["a/b.txt", "c.txt"]);
    expect(bytes.includes("hello")).toBe(true);
  });

  it("leaves a Bedrock streaming request unanswered as a stream unless asked", async () => {
    const { port } = await mock({ script: "text" });
    const reply = await fetch(
      `http://127.0.0.1:${String(port)}/model/some.model/invoke-with-response-stream`,
      {
        method: "POST",
        body: "{}",
      },
    );

    expect(reply.headers.get("content-type")).toBe("application/json");
  });

  it("works in the directory it is given", async () => {
    const { port } = await mock({ script: "tools", workDir: "/elsewhere" });
    const message = await ask(port, conversation(0));
    expect(JSON.stringify(message["content"])).toContain("/elsewhere/a.txt");
  });

  it("streams the message as server-sent events in the Messages order", async () => {
    const { port } = await mock({ script: "tools" });
    const answer = await call({
      port,
      path: "/v1/messages",
      method: "POST",
      body: body(conversation(0), { stream: true }),
    });
    expect(answer.headers["content-type"]).toBe("text/event-stream");
    const events = answer.body
      .split("\n\n")
      .filter((chunk) => chunk !== "")
      .map((chunk) => {
        const [event, data] = chunk.split("\n");

        return {
          event: event?.replace("event: ", ""),
          data: JSON.parse(data?.replace("data: ", "") ?? "") as unknown,
        };
      });
    expect(events.map((entry) => entry.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(events[2]?.data).toMatchObject({
      delta: { type: "input_json_delta", partial_json: '{"file_path":"/work/a.txt"}' },
    });
    expect(events[4]?.data).toMatchObject({ delta: { stop_reason: "tool_use" } });
  });

  it("answers count_tokens, and OPTIONS for a page on another origin", async () => {
    const { port } = await mock({});
    const count = await call({
      port,
      path: "/v1/messages/count_tokens",
      method: "POST",
      body: "{}",
    });
    expect(JSON.parse(count.body)).toEqual({ input_tokens: 10 });
    const options = await call({ port, path: "/v1/messages", method: "OPTIONS" });
    expect(options.status).toBe(204);
    expect(options.headers["access-control-allow-origin"]).toBe("*");
  });

  it("holds back the first reply to a request with tools, and only that one", async () => {
    const delay = 300;
    const { port } = await mock({ script: "text", delayFirstReplyMs: delay });
    const timed = async (): Promise<number> => {
      const start = performance.now();
      await ask(port, conversation(0));

      return performance.now() - start;
    };
    const first = await timed();
    const second = await timed();
    expect(first).toBeGreaterThanOrEqual(delay - 20);
    expect(second).toBeLessThan(delay / 2);
  });

  it("records a summary of each request", async () => {
    const { port, requests } = await mock({ script: "tools" });
    await ask(port, conversation(1));
    await call({ port, path: "/v1/messages/count_tokens", method: "POST", body: "not json" });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      method: "POST",
      url: "/v1/messages",
      toolCount: 1,
      messageCount: 3,
      result: '"r"',
      resultIsError: false,
    });
    expect(requests[0]?.shape).toContain("assistant:tool_use | user:tool_result");
    expect(requests[1]).toMatchObject({ toolCount: 0, messageCount: 0 });
  });

  it("records the whole text of every text block of the conversation, and none of a tool result", async () => {
    const { port, requests } = await mock({ script: "tools" });
    const long = "x".repeat(300);
    await ask(port, [
      { role: "user", content: "plain turn" },
      { role: "assistant", content: [{ type: "text", text: long }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t0", content: "a result" },
          { type: "text", text: "after the result" },
        ],
      },
    ]);
    expect(requests[0]?.messageText).toBe(`plain turn\n${long}\nafter the result`);
  });

  it("closes while a delayed reply is pending", async () => {
    const running = await startMockMessages({ delayFirstReplyMs: 60_000 });
    const pending = call({
      port: running.port,
      path: "/v1/messages",
      method: "POST",
      body: body([]),
    });
    pending.catch(() => undefined);
    await setTimeout(CLOSE_GRACE_MS);
    await running.close();
    await expect(pending).rejects.toThrow();
  });

  it("answers a faulted request with the status it names and carries on after it", async () => {
    const running = await mock({
      fault: (attempt) => (attempt === 1 ? { status: 529, retryAfterSeconds: 3 } : undefined),
    });
    const first = await call({
      port: running.port,
      path: "/v1/messages",
      method: "POST",
      body: body([]),
    });
    const second = await call({
      port: running.port,
      path: "/v1/messages",
      method: "POST",
      body: body([]),
    });

    expect([first.status, second.status]).toEqual([529, 200]);
    expect(first.body).toContain("overloaded_error");
  });

  it("holds a stalled request for the time it names, then answers it", async () => {
    const running = await mock({ fault: () => ({ stallMs: 150 }) });
    const begun = performance.now();
    const answer = await call({
      port: running.port,
      path: "/v1/messages",
      method: "POST",
      body: body([]),
    });

    expect(answer.status).toBe(200);
    expect(performance.now() - begun).toBeGreaterThanOrEqual(140);
  });

  it("drops the connection of a request marked to be dropped", async () => {
    const running = await mock({ fault: () => ({ drop: true }) });

    await expect(
      call({ port: running.port, path: "/v1/messages", method: "POST", body: body([]) }),
    ).rejects.toThrow();
  });

  it("records cache_control markers, the output config and the metadata of a request", async () => {
    const running = await mock({});
    await call({
      port: running.port,
      path: "/v1/messages",
      method: "POST",
      body: body(
        [
          {
            role: "user",
            content: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }],
          },
        ],
        {
          output_config: { effort: "high" },
          metadata: { user_id: "u" },
          system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
        },
      ),
    });

    expect(running.requests[0]?.body).toMatchObject({
      cacheControlCount: 2,
      outputConfig: { effort: "high" },
      metadata: { user_id: "u" },
    });
  });

  it("sends the start of a streamed reply and holds the rest back when told to stall mid-stream", async () => {
    const running = await mock({ fault: () => ({ stallMidStreamMs: 300 }) });
    const chunks: { at: number; text: string }[] = [];
    const begun = performance.now();
    await new Promise<void>((resolve, reject) => {
      const request = http.request(
        {
          port: running.port,
          path: "/v1/messages",
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (response) => {
          response.on("data", (chunk: Buffer) => {
            chunks.push({ at: performance.now() - begun, text: chunk.toString() });
          });
          response.on("end", resolve);
        },
      );
      request.on("error", reject);
      request.end(body([], { stream: true }));
    });

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]?.text).toContain("message_start");
    expect((chunks.at(-1)?.at ?? 0) - (chunks[0]?.at ?? 0)).toBeGreaterThanOrEqual(250);
  });

  it("records when each request was received", async () => {
    const running = await mock({});
    const before = Date.now();
    await call({ port: running.port, path: "/v1/messages", method: "POST", body: body([]) });

    expect(running.requests[0]?.receivedAt).toBeGreaterThanOrEqual(before);
  });

  it("answers a request marked as refused with no content and the category in its stop details", async () => {
    const { port } = await mock({ fault: () => ({ refusal: { category: "cyber" } }) });

    expect(await ask(port, conversation(0))).toMatchObject({
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber" },
    });
  });

  it("ends a streamed reply with the error event it is told to send after the start", async () => {
    const { port } = await mock({
      fault: () => ({ errorMidStream: { type: "api_error", message: "broke" } }),
    });
    const answer = await call({
      port,
      path: "/v1/messages",
      method: "POST",
      body: body(conversation(0), { stream: true }),
    });

    expect([...answer.body.matchAll(/^event: (\w+)$/gmu)].map(([, name]) => name)).toEqual([
      "message_start",
      "error",
    ]);
    expect(answer.body).toContain('"message":"broke"');
  });

  it("puts a fault's headers on its reply, and gives the fault the request it decides on", async () => {
    const seen: string[] = [];
    const { port } = await mock({
      fault: (_attempt, request) => {
        seen.push(request.url);

        return { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" } };
      },
    });
    const answer = await call({
      port,
      path: "/v1/messages",
      method: "POST",
      body: body(conversation(0)),
    });

    expect(answer.headers["anthropic-ratelimit-unified-status"]).toBe("rejected");
    expect(seen).toEqual(["/v1/messages"]);
  });

  it("answers a plain Bedrock call with a message, and lets a fault refuse it", async () => {
    const { port } = await mock({
      bedrockStream: "eventstream",
      fault: (_attempt, request) => (request.url.includes("denied") ? { status: 403 } : undefined),
    });
    const invoke = async (model: string) =>
      call({ port, path: `/model/${model}/invoke`, method: "POST", body: body(conversation(0)) });
    const allowed = await invoke("allowed");

    expect(JSON.parse(allowed.body)).toMatchObject({ model: "allowed", type: "message" });
    expect((await invoke("denied")).status).toBe(403);
  });

  it("replies with the given text, and reports a usage that depends on the request", async () => {
    const { port } = await mock({
      reply: "given reply",
      inputTokens: (attempt) => (attempt === 1 ? 900 : 1),
    });
    const first = await ask(port, conversation(0));
    const second = await ask(port, conversation(0));

    expect(first["content"]).toEqual([{ type: "text", text: "given reply" }]);
    expect(first["usage"]).toMatchObject({ input_tokens: 900 });
    expect(second["usage"]).toMatchObject({ input_tokens: 1 });
  });

  it("answers a model list with the ids it was given", async () => {
    const { port } = await mock({ models: { ids: ["claude-one"] } });
    const answer = await call({ port, path: "/v1/models?limit=1000", method: "GET" });

    expect(JSON.parse(answer.body)).toMatchObject({
      data: [{ id: "claude-one", display_name: "claude-one (mock)" }],
    });
  });

  it("runs a call as a task only for a client that declares the tasks extension", async () => {
    const { port } = await mock({
      mcp: {
        tasks: true,
        tools: [{ name: "job", description: "Runs.", output: "job-done", taskMs: 0 }],
      },
    });
    const rpc = async (method: string, params: object): Promise<unknown> => {
      const answer = await call({
        port,
        path: "/mcp",
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });

      return JSON.parse(answer.body);
    };
    const declared = {
      "io.modelcontextprotocol/clientCapabilities": {
        extensions: { "io.modelcontextprotocol/tasks": {} },
      },
    };

    expect(await rpc("server/discover", {})).toMatchObject({
      result: { supportedVersions: ["2026-07-28"] },
    });
    expect(await rpc("tools/call", { name: "job" })).toMatchObject({
      result: { resultType: "complete", content: [{ text: "job-done" }] },
    });
    expect(await rpc("tools/call", { name: "job", _meta: declared })).toMatchObject({
      result: { resultType: "task", taskId: "task-1", status: "working" },
    });
    expect(await rpc("tasks/get", { taskId: "task-1" })).toMatchObject({
      result: { status: "completed", result: { content: [{ text: "job-done" }] } },
    });
  });
});

describe("the mock's OAuth endpoints", () => {
  it("answers the token endpoint with its access token and the scope asked for, recording the grant's fields", async () => {
    const tokens = await startMockMessages({ oauthToken: "probe-access" });
    try {
      const answer = await call({
        port: tokens.port,
        path: "/v1/oauth/token",
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=r&scope=user%3Ainference+user%3Aprofile",
      });

      expect(JSON.parse(answer.body)).toMatchObject({
        access_token: "probe-access",
        token_type: "Bearer",
        scope: "user:inference user:profile",
      });
      expect(tokens.requests.at(-1)?.form).toMatchObject({ grant_type: "refresh_token" });
    } finally {
      await tokens.close();
    }
  });

  it("guards its MCP server with a sign-in, sends the authorisation back to the client's redirect with its state, and lets the access token in", async () => {
    const guarded = await startMockMessages({
      mcp: { tools: [], oauth: { accessToken: "probe-mcp-access" } },
    });
    try {
      const initialize = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      });
      const refused = await call({
        port: guarded.port,
        path: "/mcp",
        method: "POST",
        body: initialize,
      });
      const back = await call({
        port: guarded.port,
        path: `/mcp-oauth/authorize?redirect_uri=${encodeURIComponent("http://localhost:45678/callback")}&state=s1`,
      });
      const admitted = await call({
        port: guarded.port,
        path: "/mcp",
        method: "POST",
        headers: { authorization: "Bearer probe-mcp-access", "content-type": "application/json" },
        body: initialize,
      });

      expect(refused.status).toBe(401);
      expect(refused.headers["www-authenticate"]).toContain(
        "/.well-known/oauth-protected-resource/mcp",
      );
      expect(back.status).toBe(302);
      expect(back.headers.location).toBe(
        "http://localhost:45678/callback?code=mock-authorisation-code&state=s1",
      );
      expect(admitted.status).toBe(200);
    } finally {
      await guarded.close();
    }
  });
});

describe("the Anthropic API paths a first-party run asks besides the model", () => {
  it("allows every domain WebFetch asks about, naming it", async () => {
    const running = await mock({});
    const answer = await call({
      port: running.port,
      path: "/api/web/domain_info?domain=example.com",
    });
    expect(JSON.parse(answer.body)).toEqual({ domain: "example.com", can_fetch: true });
  });

  it("answers the policy limits and metrics opt-out checks with no restriction", async () => {
    const running = await mock({});
    const limits = await call({ port: running.port, path: "/api/claude_code/policy_limits" });
    expect(JSON.parse(limits.body)).toEqual({ restrictions: {} });
    const metrics = await call({
      port: running.port,
      path: "/api/claude_code/organizations/metrics_enabled",
    });
    expect(JSON.parse(metrics.body)).toEqual({ metrics_logging_enabled: false });
  });

  it("records the body of a request that is not to the model as text", async () => {
    const running = await mock({});
    await call({
      port: running.port,
      path: "/v1/logs",
      method: "POST",
      body: '{"resourceLogs":[]}',
    });
    expect(running.requests.at(-1)?.text).toBe('{"resourceLogs":[]}');
  });

  it("holds a request for a held path until it is closed, and answers the rest", async () => {
    const running = await mock({ holdPaths: ["/slow"] });
    let answered = false;
    void call({ port: running.port, path: "/slow?x=1" }).then(
      () => {
        answered = true;
      },
      () => {
        answered = true;
      },
    );
    const other = await call({ port: running.port, path: "/fast" });
    expect(other.status).toBe(200);
    await setTimeout(CLOSE_GRACE_MS);
    expect(answered).toBe(false);
    expect(running.requests.map((request) => request.url)).toContain("/slow?x=1");
  });

  it("gives a plan the mock's own origin", async () => {
    const origins: string[] = [];
    const running = await mock({
      script: "tools",
      plan: (context) => {
        origins.push(context.origin);

        return undefined;
      },
    });
    await ask(running.port, [{ role: "user", content: "go" }]);
    expect(origins).toEqual([`http://127.0.0.1:${String(running.port)}`]);
  });
});
