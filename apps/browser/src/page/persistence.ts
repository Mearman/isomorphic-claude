/**
 * What the chat page keeps of a session in the browser's IndexedDB (`provider-idb`): the CLI's files at the paths it sees, its conversation id and the transcript, so a reload resumes the conversation and any other tab with the same session open sees the same files and turns. Nothing here elects a leader: every tab writes through its own connection and the browser orders the transactions.
 */
import type { Files } from "claude-runtime/host/protocol.ts";
import { isKeptPath, KEPT_ROOTS } from "claude-runtime/runner/dump.ts";
import { isProviderError } from "providers-contract/errors.ts";
import type { IdbProvider } from "provider-idb/session.ts";
import type { Turn } from "./state.ts";

/** The directory of the page's own records; the CLI never sees it and it is never part of `Files`. */
const PAGE_DIRECTORY = "/.page";
const SESSION_FILE = `${PAGE_DIRECTORY}/session-id`;
const TURNS_DIRECTORY = `${PAGE_DIRECTORY}/turns`;
const TIME_DIGITS = 15;
const POSITION_DIGITS = 6;
const RADIX = 36;
const ID_SUFFIX_LENGTH = 8;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What a session holds. */
export interface Snapshot {
  readonly files: Files;
  readonly turns: readonly Turn[];
  readonly sessionId: string | null;
}

/** What the page asks of a stored session. */
export interface PageSession {
  /** The name of the session, which a run is given so the CLI works on the same files. */
  readonly id: string;
  /** Reads the whole session. It changes nothing in this connection: what the page does not take in must not count as seen. */
  load: () => Promise<Snapshot>;
  /** Records that the page now shows `snapshot` (a result of `load`), so a later `save` writes only what differs from it. */
  adopt: (snapshot: Snapshot) => void;
  /** Records that the stored files are `files`, which a run wrote through its own connection, so a later `save` leaves them alone; the turns and the conversation id are untouched. */
  adoptFiles: (files: Readonly<Files>) => void;
  /** Writes what changed since the last `adopt` or `save` of this connection: files that differ, turns that are new or finished, the conversation id. A file or turn this connection never saw is left alone, so a tab never undoes another's write. */
  save: (snapshot: Readonly<Snapshot>) => Promise<void>;
  /** Calls `onChange` after a write by any connection, this one included; returns the way to stop. */
  watch: (onChange: () => void) => () => void;
}

/** The text of a turn as stored. */
const turnText = (turn: Readonly<Turn>): string => JSON.stringify(turn);

/** Whether a parsed value has the fields of a turn. */
function isTurn(value: unknown): value is Turn {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "prompt") === "string" &&
    typeof Reflect.get(value, "stdout") === "string" &&
    typeof Reflect.get(value, "stderr") === "string" &&
    typeof Reflect.get(value, "stopped") === "boolean"
  );
}

/** A name that sorts by creation time, then by position among the turns one save creates, then is unique: two turns made in the same millisecond keep their order. */
function newTurnName(position: number): string {
  const time = `${String(Date.now()).padStart(TIME_DIGITS, "0")}-${String(position).padStart(POSITION_DIGITS, "0")}`;
  const suffix = Math.random()
    .toString(RADIX)
    .slice(2, 2 + ID_SUFFIX_LENGTH)
    .padEnd(ID_SUFFIX_LENGTH, "0");

  return `${time}-${suffix}.json`;
}

/** What this connection last took in or wrote, to write only differences. */
interface Saved {
  readonly files: Files;
  readonly turns: readonly { name: string; text: string }[];
  readonly sessionId: string | null;
}

/** The stored session of one `provider-idb` connection. */
export function createPageSession(provider: IdbProvider): PageSession {
  const { fs } = provider;
  let saved: Saved = { files: {}, turns: [], sessionId: null };
  const keep = (next: Saved): void => {
    saved = next;
  };
  /** The stored turn files each loaded snapshot was read from, so adopting one knows their names. */
  const turnFiles = new WeakMap<object, { name: string; text: string }[]>();

  const readText = async (path: string): Promise<string> =>
    decoder.decode(await fs.readFile({ path }));

  /** The text of a file another connection (or this one's own save) may have removed since it was listed: a file that is gone is not part of the session any more. */
  const readIfThere = async (path: string): Promise<string | undefined> =>
    readText(path).catch((error: unknown) => {
      if (isProviderError(error) && error.data.code === "ENOENT") return undefined;
      throw error;
    });

  const writeText = async (path: string, text: string): Promise<void> => {
    await fs.mkdir({ path: path.slice(0, path.lastIndexOf("/")) || "/", recursive: true });
    await fs.writeFile({ path, data: encoder.encode(text), flag: "w" });
  };

  /** The entries of a directory, or none when it is not there. */
  const entriesOf = async (path: string) =>
    fs.readdir({ path }).catch((error: unknown) => {
      if (isProviderError(error) && error.data.code === "ENOENT") return [];
      throw error;
    });

  /** Every regular file below `directory`, by absolute path, outside the page's own records. */
  const filesBelow = async (directory: string): Promise<Files> => {
    const entries = await entriesOf(directory);
    const parts = await Promise.all(
      entries.map(async (entry): Promise<Files> => {
        const path = `${directory === "/" ? "" : directory}/${entry.name}`;
        if (path === PAGE_DIRECTORY) return {};
        if (entry.type === "directory") {
          return filesBelow(path);
        }
        if (entry.type !== "file") return {};
        const text = await readIfThere(path);

        return text === undefined ? {} : { [path]: text };
      }),
    );

    return parts.reduce<Files>((all, part) => ({ ...all, ...part }), {});
  };

  /** The writes that bring the stored session from `before` to `snapshot`. */
  const writesFor = (before: Readonly<Saved>, snapshot: Readonly<Snapshot>, next: Saved) => {
    const changed = Object.entries(next.files).filter(
      ([path, text]) => before.files[path] !== text,
    );
    const removed = Object.keys(before.files).filter((path) => !(path in next.files));
    const newTurns = next.turns.filter((turn, index) => before.turns[index]?.text !== turn.text);
    const goneTurns = before.turns.slice(next.turns.length);

    return async (): Promise<void> => {
      await Promise.all(changed.map(async ([path, text]) => writeText(path, text)));
      await Promise.all(
        removed.map(async (path) => fs.rm({ path, recursive: false, force: true })),
      );
      await Promise.all(
        newTurns.map(async (turn) => writeText(`${TURNS_DIRECTORY}/${turn.name}`, turn.text)),
      );
      await Promise.all(
        goneTurns.map(async (turn) =>
          fs.rm({ path: `${TURNS_DIRECTORY}/${turn.name}`, recursive: false, force: true }),
        ),
      );
      if (snapshot.sessionId === before.sessionId) return;
      if (snapshot.sessionId === null) {
        await fs.rm({ path: SESSION_FILE, recursive: false, force: true });
      } else await writeText(SESSION_FILE, snapshot.sessionId);
    };
  };

  return {
    id: provider.id,
    load: async () => {
      const files = (await Promise.all(KEPT_ROOTS.map(filesBelow))).reduce<Files>(
        (all, part) => ({ ...all, ...part }),
        {},
      );
      const names = (await entriesOf(TURNS_DIRECTORY)).map((entry) => entry.name).sort();
      const stored = (
        await Promise.all(
          names.map(async (name) => ({
            name,
            text: await readIfThere(`${TURNS_DIRECTORY}/${name}`),
          })),
        )
      ).flatMap(({ name, text }) => (text === undefined ? [] : [{ name, text }]));
      const turns = stored.flatMap(({ text }) => {
        const parsed: unknown = JSON.parse(text);

        return isTurn(parsed) ? [parsed] : [];
      });
      const sessionId = (await readIfThere(SESSION_FILE)) ?? null;
      const snapshot: Snapshot = { files, turns, sessionId: sessionId === "" ? null : sessionId };
      turnFiles.set(snapshot, stored);

      return snapshot;
    },

    adopt: (snapshot) => {
      keep({
        files: snapshot.files,
        turns: turnFiles.get(snapshot) ?? [],
        sessionId: snapshot.sessionId,
      });
    },

    adoptFiles: (files) => {
      keep({ ...saved, files });
    },

    save: async (snapshot) => {
      const before = saved;
      const next: Saved = {
        files: Object.fromEntries(
          Object.entries(snapshot.files).filter(([path]) => !path.startsWith(`${PAGE_DIRECTORY}/`)),
        ),
        turns: snapshot.turns.map((turn, index) => ({
          name: before.turns[index]?.name ?? newTurnName(index),
          text: turnText(turn),
        })),
        sessionId: snapshot.sessionId,
      };
      /* The new state is remembered before the writes start, so a second save that overlaps this one
         writes only what this one does not; a failed write forgets it again and the next save retries. */
      keep(next);
      try {
        await writesFor(before, snapshot, next)();
      } catch (error) {
        keep(before);
        throw error;
      }
    },

    watch: (onChange) =>
      fs.onChange((change) => {
        if (change.paths.some((path) => isKeptPath(path) || path.startsWith(TURNS_DIRECTORY)))
          onChange();
      }),
  };
}
