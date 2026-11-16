/** Turns of every shape the transcript shows, built from the stream lines the CLI writes, for the stories. */
import type { Turn } from "./state.ts";
import {
  assistant,
  delta,
  done,
  init,
  lines,
  messageStart,
  toolResult,
  toolUse,
} from "./stream.fixtures.ts";

/** A turn for a prompt with the given output and no standard error. */
function turn(prompt: string, stdout: string, extra: Partial<Turn> = {}): Turn {
  return { prompt, stdout, stderr: "", stopped: false, ...extra };
}

/** A tool call that was answered. */
function readCall(id: string, path: string): string {
  return lines(
    assistant(toolUse(id, "Read", { file_path: path })),
    toolResult(id, `contents of ${path}`),
  );
}

/** A message sent and nothing written back yet. */
export const sentTurn: Turn = turn("Read /work/a.txt and tell me its second line.", "");

/** A plain answer with no tool call. */
export const plainReplyTurn: Turn = turn(
  "Say hello",
  lines(init, assistant({ type: "text", text: "Hello. How can I help with the files?" }), done),
);

/** An answer still arriving as text deltas. */
export const streamingTurn: Turn = turn(
  "Read /work/a.txt and tell me its second line.",
  lines(init, messageStart, delta("The second line of "), delta("/work/a.txt is")),
);

/** A tool call that was answered, which the transcript shows closed. */
export const toolCallTurn: Turn = turn(
  "Read /work/a.txt and tell me its second line.",
  lines(
    init,
    assistant(toolUse("t1", "Read", { file_path: "/work/a.txt" })),
    toolResult("t1", "alpha line\nsecond line\n"),
    assistant({ type: "text", text: "Its second line is `second line`." }),
    done,
  ),
);

/** A tool call that has no answer yet. */
export const pendingToolTurn: Turn = turn(
  "Search the files for alpha",
  lines(init, assistant(toolUse("t1", "Grep", { pattern: "alpha", path: "/work" }))),
);

/** A tool call whose answer is an error. */
export const toolErrorTurn: Turn = turn(
  "Read /work/missing.txt",
  lines(
    init,
    assistant(toolUse("t1", "Read", { file_path: "/work/missing.txt" })),
    toolResult("t1", "ENOENT: no such file or directory, open '/work/missing.txt'", true),
    assistant({ type: "text", text: "That file does not exist." }),
    done,
  ),
);

/** Many tool calls in one answer, enough to make the transcript scroll. */
export const manyToolsTurn: Turn = turn(
  "Read every file under /work",
  lines(
    init,
    ...Array.from({ length: 12 }, (_, index) => {
      const id = `t${String(index)}`;

      return [
        assistant(toolUse(id, "Read", { file_path: `/work/file-${String(index)}.txt` })),
        toolResult(id, `contents of file ${String(index)}`),
      ];
    }).flat(),
    assistant({ type: "text", text: "I read all twelve files." }),
    done,
  ),
);

/** A run that ended in an error. */
export const failedTurn: Turn = turn(
  "Read /work/a.txt",
  lines(init, {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: "The gateway refused the connection",
    session_id: "sess-1",
  }),
);

/** A run the person stopped part way. */
export const stoppedTurn: Turn = turn(
  "Read every file under /work",
  readCall("t1", "/work/a.txt"),
  { stopped: true },
);

/** A run whose output includes a line that is not JSON, such as a crash. */
export const noteTurn: Turn = turn("Read /work/a.txt", "TypeError: fetch failed\n", {
  stderr: "at process.run (cli.js:1:1)",
});
