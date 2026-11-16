import { useLayoutEffect, useMemo, useRef, type ReactElement } from "react";
import { Disclosure } from "./controls/Disclosure.tsx";
import type { Turn } from "./state.ts";
import { parseOutput, type TranscriptItem } from "./transcript.ts";
import * as styles from "./transcript.css.ts";

/** How close to the end, in pixels, the reader must be for new output to keep the end in view. */
const STICK_DISTANCE = 60;
/** How many characters of a non-JSON output line the transcript shows. */
const NOTE_LIMIT = 300;

/** The properties of a {@link Transcript}. */
export interface TranscriptProps {
  readonly turns: readonly Turn[];
  /** Whether the newest turn is still being written, which shows its streaming text. */
  readonly running: boolean;
}

/** One assistant item: text, or a tool call that opens to show its answer. */
function Item({ item }: { readonly item: TranscriptItem }): ReactElement {
  if (item.kind === "text") return <div className={styles.text}>{item.text}</div>;

  return (
    <Disclosure
      className={styles.tool[item.status]}
      panelClassName={styles.toolOutput}
      summary={
        <>
          <span className={styles.toolName}>{item.name}</span>
          <span className={styles.toolArgument}>{`(${item.summary})`}</span>
        </>
      }
    >
      {item.output}
    </Disclosure>
  );
}

/** One message and the CLI's answer to it. */
function TurnView({ turn, live }: { readonly turn: Turn; readonly live: boolean }): ReactElement {
  const parsed = useMemo(() => parseOutput(turn.stdout), [turn.stdout]);

  return (
    <div className={styles.turn}>
      <div className={styles.user}>{turn.prompt}</div>
      {parsed.items.map((item) => (
        <Item key={item.kind === "tool" ? item.id : item.text} item={item} />
      ))}
      {live && parsed.partial !== "" ? <div className={styles.text}>{parsed.partial}</div> : null}
      {parsed.notes.map((note) => (
        <div key={note} className={styles.meta.bad}>
          {note.slice(0, NOTE_LIMIT)}
        </div>
      ))}
      {turn.stopped ? <div className={styles.meta.bad}>stopped</div> : null}
      {parsed.result === null ? null : (
        <div className={parsed.result.failed ? styles.meta.bad : styles.meta.plain}>
          {parsed.result.text}
        </div>
      )}
    </div>
  );
}

/** The conversation: each message as the person sent it, and under it what the CLI wrote, from its stream-json output. */
export function Transcript({ turns, running }: TranscriptProps): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null && stuck.current) element.scrollTop = element.scrollHeight;
  });

  return (
    <div
      ref={box}
      id="output"
      className={styles.output}
      aria-live="polite"
      onScroll={(event) => {
        const element = event.currentTarget;
        stuck.current =
          element.scrollHeight - element.scrollTop - element.clientHeight < STICK_DISTANCE;
      }}
    >
      {turns.map((turn, index) => (
        <TurnView
          key={`${String(index)}:${turn.prompt}`}
          turn={turn}
          live={running && index === turns.length - 1}
        />
      ))}
    </div>
  );
}
