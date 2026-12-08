import { memo, useLayoutEffect, useMemo, useRef, type ReactElement, type ReactNode } from "react";
import { Box, Code, Group, Paper, Stack, Text, Title } from "@mantine/core";
import { Button } from "../controls/Button.tsx";
import { Disclosure } from "../controls/Disclosure.tsx";
import { Markdown } from "../markdown.tsx";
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
/** Heading level for the empty-state onboarding card title. */
const EMPTY_HEADING_ORDER = 2;
/** Font weight for the empty-state onboarding card title. */
const EMPTY_TITLE_WEIGHT = 600;
/** Font weight for the starter prompts section label. */
const EMPTY_LABEL_WEIGHT = 500;
/** Starter prompt pills shown when the conversation has no turns. */
const STARTER_PROMPTS = [
  "Read /work/a.txt and tell me its second line.",
  "Explain the files in /work",
  "Write a unit-tested helper in /work",
] as const;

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
  /** Whether the page's origin hosts `/relay` endpoints; defaults to true. */
  readonly hasRelay?: boolean;
  /** Whether the page's origin also hosts `/gw` loopback gateways; defaults to `hasRelay`. */
  readonly hasGateway?: boolean;
  /** Called when a starter prompt pill in the empty-state card is clicked. */
  readonly onSelectPrompt?: (prompt: string) => void;
}

/** One assistant item: Markdown text, or a tool call that opens to show its answer. */
function ItemView({ item }: { readonly item: TranscriptItem }): ReactElement {
  if (item.kind === "text") {
    return (
      <Box py={TOOL_OUTPUT_OFFSET}>
        <Markdown text={item.text} />
      </Box>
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

const Item = memo(ItemView);

/** Onboarding card shown before the first message when no banner is displayed. */
function EmptyState({
  hasRelay,
  hasGateway,
  onSelectPrompt,
}: Readonly<{
  hasRelay: boolean;
  hasGateway: boolean;
  onSelectPrompt?: (prompt: string) => void;
}>): ReactElement {
  let guidance =
    "Static hosting mode: enter your Anthropic API key below to send requests directly from this browser. Interactive /login requires a local relay server, which is unavailable here.";
  if (hasRelay && hasGateway) {
    guidance =
      "Authenticate below using the local gateway, an Anthropic API key, an OAuth token, or interactive Terminal mode for /login (which requires this local relay).";
  } else if (hasRelay) {
    guidance =
      "Hosted Anthropic relay: authenticate below with an Anthropic API key, a Setup token (OAuth), a bearer token, or Terminal mode for /login. Configure a custom relay URL in Advanced for a local gateway.";
  }

  return (
    <Paper id="empty-state" withBorder radius="md" p="md">
      <Stack gap="sm">
        <Title order={EMPTY_HEADING_ORDER} size="h5" fw={EMPTY_TITLE_WEIGHT}>
          Start a conversation
        </Title>
        <Text size="sm" c="dimmed">
          {guidance}
        </Text>
        <Stack gap="xs">
          <Text size="xs" fw={EMPTY_LABEL_WEIGHT} c="dimmed">
            Starter prompts
          </Text>
          <Group gap="xs" wrap="wrap">
            {STARTER_PROMPTS.map((prompt) => (
              <Button
                key={prompt}
                size="xs"
                variant="plain"
                radius="xl"
                onClick={() => {
                  onSelectPrompt?.(prompt);
                }}
              >
                {prompt}
              </Button>
            ))}
          </Group>
        </Stack>
      </Stack>
    </Paper>
  );
}

/** One message and the CLI's answer to it. */
function TurnView({ turn, live }: { readonly turn: Turn; readonly live: boolean }): ReactElement {
  const parsed = useMemo(() => parseOutput(turn.stdout), [turn.stdout]);
  const textOccurrences = new Map<string, number>();
  const keyedItems = parsed.items.map((item) => {
    if (item.kind === "tool") return { key: item.id, item };
    const count = (textOccurrences.get(item.text) ?? 0) + 1;
    textOccurrences.set(item.text, count);

    return { key: `text:${String(count)}:${item.text}`, item };
  });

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
      {keyedItems.map(({ key, item }) => (
        <Item key={key} item={item} />
      ))}
      {live && parsed.partial !== "" ? (
        <Box py={TOOL_OUTPUT_OFFSET}>
          <Markdown text={parsed.partial} />
        </Box>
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
export function Transcript({
  turns,
  running,
  banner = null,
  hasRelay = true,
  hasGateway = hasRelay,
  onSelectPrompt,
}: TranscriptProps): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null && stuck.current) element.scrollTop = element.scrollHeight;
  });

  const showEmpty = turns.length === 0 && (banner === null || banner === false);

  return (
    <Stack
      ref={box}
      gap={turns.length === 0 ? 0 : "md"}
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
      {showEmpty ? (
        <EmptyState
          hasRelay={hasRelay}
          hasGateway={hasGateway}
          {...(onSelectPrompt === undefined ? {} : { onSelectPrompt })}
        />
      ) : null}
      <Stack id="output" gap="md">
        {turns.map((turn, index) => (
          <TurnView
            key={`${String(index)}:${turn.prompt}`}
            turn={turn}
            live={running && index === turns.length - 1}
          />
        ))}
      </Stack>
    </Stack>
  );
}
