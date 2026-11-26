/**
 * Reads the conversation of an interactive run from the session records Claude Code writes under its projects directory: a run in a terminal prints nothing the page can parse, so its turns come from these.
 */
import type { Files } from "claude-runtime/host/protocol.ts";
import { z } from "zod";
import type { Turn } from "./state.ts";

/** A session's record file: directly inside a project's directory, so a subagent's own records, which are nested deeper, are not read. */
const RECORD_FILE = /^\/home\/user\/\.claude\/projects\/[^/]+\/[^/]+\.jsonl$/u;
/** What the CLI writes as the person's message when they interrupt a turn. */
const INTERRUPTED = "[Request interrupted by user";

const recordSchema = z.looseObject({
  type: z.string(),
  uuid: z.string(),
  sessionId: z.string(),
  timestamp: z.string(),
  subtype: z.string().optional(),
  durationMs: z.number().optional(),
  isMeta: z.boolean().optional(),
  isSidechain: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
  message: z.looseObject({ content: z.union([z.string(), z.array(z.unknown())]) }).optional(),
});

type SessionRecord = z.infer<typeof recordSchema>;

const textBlockSchema = z.looseObject({ type: z.literal("text"), text: z.string() });
const toolResultBlockSchema = z.looseObject({ type: z.literal("tool_result") });

/** The records of the conversation itself in one file's text; a line that is not one, or not yet whole, is left out. */
function recordsOf(text: string): readonly SessionRecord[] {
  return text.split("\n").flatMap((line) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return [];
    }
    const record = recordSchema.safeParse(value);

    return record.success && record.data.isSidechain !== true ? [record.data] : [];
  });
}

/** Every record file's records. */
function allRecords(files: Readonly<Files>): readonly SessionRecord[] {
  return Object.entries(files)
    .filter(([path]) => RECORD_FILE.test(path))
    .flatMap(([, text]) => recordsOf(text));
}

/** The identifiers of the records `files` already holds, to tell a later run's records apart from them. */
export function recordIds(files: Readonly<Files>): ReadonlySet<string> {
  return new Set(allRecords(files).map(({ uuid }) => uuid));
}

/** The text a person sent, or undefined when the record is not one: a tool's result, or a note the CLI wrote for itself. */
function promptOf(record: Readonly<SessionRecord>): string | undefined {
  const content = record.message?.content;
  if (record.type !== "user" || content === undefined) return undefined;
  if (record.isMeta === true || record.isCompactSummary === true) return undefined;
  const text =
    typeof content === "string"
      ? content
      : content
          .flatMap((block) => {
            const parsed = textBlockSchema.safeParse(block);

            return parsed.success ? [parsed.data.text] : [];
          })
          .join("\n");
  const command = /<command-name>([^<]*)<\/command-name>/u.exec(text)?.[1];
  if (command !== undefined) {
    const given = /<command-args>([\s\S]*?)<\/command-args>/u.exec(text)?.[1] ?? "";

    return `${command} ${given}`.trim();
  }

  return text === "" || text.startsWith("<local-command-") ? undefined : text;
}

/** Whether the record answers a tool call. */
function isToolResult(record: Readonly<SessionRecord>): boolean {
  const content = record.message?.content;

  return (
    record.type === "user" &&
    Array.isArray(content) &&
    content.some((block) => toolResultBlockSchema.safeParse(block).success)
  );
}

/** A turn as it is gathered: the records after the person's message, as the stream-json lines the transcript reads. */
interface Gathered {
  readonly prompt: string;
  readonly lines: readonly string[];
  readonly replies: number;
  readonly stopped: boolean;
}

/** The turns so far with `record` taken into the newest. */
function take(turns: readonly Gathered[], record: Readonly<SessionRecord>): readonly Gathered[] {
  const prompt = promptOf(record);
  const interrupted = prompt?.startsWith(INTERRUPTED) === true;
  if (prompt !== undefined && !interrupted) {
    return [...turns, { prompt, lines: [], replies: 0, stopped: false }];
  }
  const last = turns.at(-1);
  if (last === undefined) return turns;
  const line = (value: unknown): Gathered => ({
    ...last,
    lines: [...last.lines, JSON.stringify(value)],
  });
  const changed = ((): Gathered => {
    if (interrupted) return { ...last, stopped: true };
    if (record.type === "assistant" || isToolResult(record)) {
      const added = line({ type: record.type, message: record.message });

      return record.type === "assistant" ? { ...added, replies: last.replies + 1 } : added;
    }
    if (record.type === "system" && record.subtype === "turn_duration") {
      return line({ type: "result", duration_ms: record.durationMs, num_turns: last.replies });
    }

    return last;
  })();

  return [...turns.slice(0, -1), changed];
}

/** What an interactive run added to the records: the turns of its conversation, and the session a later message resumes to continue it. */
export interface Recorded {
  readonly turns: readonly Turn[];
  readonly sessionId: string | null;
}

/**
 * The turns recorded in `files` since the records `earlier` names, oldest first.
 * @param files - The page's files, the session records among them.
 * @param earlier - The records that were there before the run, from `recordIds`.
 * @returns The new turns, and the session of the newest one; no session when there are none.
 */
export function recordedSince(files: Readonly<Files>, earlier: ReadonlySet<string>): Recorded {
  const added = allRecords(files)
    .filter(({ uuid }) => !earlier.has(uuid))
    .toSorted((a, b) => a.timestamp.localeCompare(b.timestamp));
  const sessions = [...new Set(added.map(({ sessionId }) => sessionId))];
  const bySession = sessions.flatMap((session) => {
    const gathered = added
      .filter(({ sessionId }) => sessionId === session)
      .reduce<readonly Gathered[]>(take, []);

    return gathered.map((turn) => ({ session, turn }));
  });

  return {
    turns: bySession.map(({ turn }) => ({
      prompt: turn.prompt,
      stdout: turn.lines.join("\n"),
      stderr: "",
      stopped: turn.stopped,
    })),
    sessionId: bySession.at(-1)?.session ?? null,
  };
}
