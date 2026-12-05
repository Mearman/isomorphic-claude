import { useLayoutEffect, useMemo, useRef, type ReactElement, type ReactNode } from "react";
import { Box, Code, Group, Paper, Stack, Text } from "@mantine/core";
import { Disclosure } from "../controls/Disclosure.tsx";
import type { Turn } from "../state.ts";
import { parseOutput, type TranscriptItem } from "../output.ts";
import * as styles from "../page.css.ts";

/** How close to the end, in pixels, the reader must be for new output to keep the end in view. */
const STICK_DISTANCE = 60;
/** How many characters of a non-JSON output line the transcript shows. */
const NOTE_LIMIT = 300;
/** Minimum height of the transcript pane so it stays readable on narrow single-column layouts. */
const TRANSCRIPT_MIN_HEIGHT = 160;
/** Maximum height of an expanded tool output block before it scrolls internally. */
const TOOL_OUTPUT_MAX_HEIGHT = 240;
/** Diameter of the status indicator dot preceding each tool call summary. */
const TOOL_DOT_SIZE = 7;
/** Gap between a tool status dot, name, and argument summary. */
const TOOL_DOT_GAP = 6;
/** Font weight for the tool name inside a tool disclosure summary. */
const TOOL_NAME_WEIGHT = 600;
/** Vertical margin around each tool disclosure row. */
const TOOL_ROW_MARGIN = 6;
/** Vertical gap between a tool summary button and its expanded output block. */
const TOOL_OUTPUT_OFFSET = 4;

type ToolStatus = Extract<TranscriptItem, { kind: "tool" }>["status"];

const TOOL_STATUS_COLOR: Readonly<Record<ToolStatus, string>> = {
  ok: "var(--mantine-color-success)",
  error: "var(--mantine-color-error)",
  pending: "dimmed",
};

/** The properties of a {@link Transcript}. */
export interface TranscriptProps {
  readonly turns: readonly Turn[];
  /** Whether the newest turn is still being written, which shows its streaming text. */
  readonly running: boolean;
  /** Optional in-pane banner (such as download/patching progress or sign-in links) rendered above the conversation. */
  readonly banner?: ReactNode;
}

/** One assistant item: text, or a tool call that opens to show its answer. */
function Item({ item }: { readonly item: TranscriptItem }): ReactElement {
  if (item.kind === "text") {
    return (
      <Text component="div" size="md" className={styles.preWrap} py={TOOL_OUTPUT_OFFSET}>
        {item.text}
      </Text>
    );
  }

  return (
    <Disclosure
      ff="monospace"
      fz="sm"
      my={TOOL_ROW_MARGIN}
      summary={
        <Group
          component="span"
          display="inline-flex"
          gap={TOOL_DOT_GAP}
          align="center"
          wrap="nowrap"
        >
          <Box
            component="span"
            aria-hidden="true"
            w={TOOL_DOT_SIZE}
            h={TOOL_DOT_SIZE}
            bdrs="50%"
            bg={TOOL_STATUS_COLOR[item.status]}
            flex="0 0 auto"
          />
          <Text span inherit fw={TOOL_NAME_WEIGHT}>
            {item.name}
          </Text>
          <Text span inherit c="dimmed">
            {`(${item.summary})`}
          </Text>
        </Group>
      }
    >
      <Code block mah={TOOL_OUTPUT_MAX_HEIGHT} ml="md" mt={TOOL_OUTPUT_OFFSET}>
        {item.output}
      </Code>
    </Disclosure>
  );
}

/** One message and the CLI's answer to it. */
function TurnView({ turn, live }: { readonly turn: Turn; readonly live: boolean }): ReactElement {
  const parsed = useMemo(() => parseOutput(turn.stdout), [turn.stdout]);

  return (
    <Stack gap="xs">
      <Paper bg="var(--mantine-color-default-hover)" radius="md" px="sm" py="xs">
        <Group gap="xs" align="flex-start" wrap="nowrap">
          <Text span c="dimmed" ff="monospace" size="sm" aria-hidden="true">
            {">"}
          </Text>
          <Text component="div" size="md" className={styles.preWrap} flex={1} miw={0}>
            {turn.prompt}
          </Text>
        </Group>
      </Paper>
      {parsed.items.map((item) => (
        <Item key={item.kind === "tool" ? item.id : item.text} item={item} />
      ))}
      {live && parsed.partial !== "" ? (
        <Text component="div" size="md" className={styles.preWrap} py={TOOL_OUTPUT_OFFSET}>
          {parsed.partial}
        </Text>
      ) : null}
      {parsed.notes.map((note) => (
        <Text key={note} component="div" size="xs" c="var(--mantine-color-error)">
          {note.slice(0, NOTE_LIMIT)}
        </Text>
      ))}
      {turn.stopped ? (
        <Text component="div" size="xs" c="var(--mantine-color-error)">
          stopped
        </Text>
      ) : null}
      {parsed.result === null ? null : (
        <Text
          component="div"
          size="xs"
          c={parsed.result.failed ? "var(--mantine-color-error)" : "dimmed"}
        >
          {parsed.result.text}
        </Text>
      )}
    </Stack>
  );
}

/** The conversation: each message as the person sent it, and under it what the CLI wrote, from its stream-json output. */
export function Transcript({ turns, running, banner = null }: TranscriptProps): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null && stuck.current) element.scrollTop = element.scrollHeight;
  });

  return (
    <Stack
      ref={box}
      id="output"
      gap="md"
      mih={TRANSCRIPT_MIN_HEIGHT}
      py={TOOL_OUTPUT_OFFSET}
      className={styles.scrollPane}
      aria-live="polite"
      onScroll={(event) => {
        const element = event.currentTarget;
        stuck.current =
          element.scrollHeight - element.scrollTop - element.clientHeight < STICK_DISTANCE;
      }}
    >
      {banner}
      {turns.map((turn, index) => (
        <TurnView
          key={`${String(index)}:${turn.prompt}`}
          turn={turn}
          live={running && index === turns.length - 1}
        />
      ))}
    </Stack>
  );
}
