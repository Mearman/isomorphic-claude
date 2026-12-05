import type { ReactElement } from "react";
import { Group, List, ListItem, Paper, Stack, Text } from "@mantine/core";
import { Button } from "../controls/Button.tsx";
import * as styles from "../page.css.ts";
import type { HostState, InputAnswer, PermissionAnswer } from "../sdk-host.ts";

/** The properties of a {@link HostPanel}. */
export interface HostPanelProps {
  /** What the page holds as the SDK host of the run in flight. */
  readonly host: HostState;
  readonly onAnswer: (requestId: string, answer: PermissionAnswer) => void;
  /** Answers an MCP server's request for input; omitted, such requests show without controls. */
  readonly onInput?: (requestId: string, answer: InputAnswer) => void;
  readonly onEndInput: () => void;
}

/** The longest input a permission request shows. */
const INPUT_LIMIT = 200;

/** What the page shows while it hosts a run as an SDK host: each permission request the CLI is waiting on, with Allow and Deny, each MCP server's request for input, with Decline and Cancel, what the CLI asked the page to show, and the control that ends the run's input so it finishes and exits. */
export function HostPanel({ host, onAnswer, onInput, onEndInput }: HostPanelProps): ReactElement {
  return (
    <Paper component="section" id="host" aria-label="SDK host" withBorder radius="md" p="sm">
      <Stack gap="xs">
        {host.pending.map((request) => (
          <Group
            key={request.requestId}
            data-request={request.requestId}
            gap="xs"
            align="center"
            wrap="nowrap"
          >
            <Text span flex={1} miw={0} ff="monospace" fz="sm" className={styles.wrapAnywhere}>
              {request.toolName} {JSON.stringify(request.input).slice(0, INPUT_LIMIT)}
            </Text>
            <Button
              size="xs"
              onClick={() => {
                onAnswer(request.requestId, "allow");
              }}
            >
              Allow
            </Button>
            <Button
              size="xs"
              onClick={() => {
                onAnswer(request.requestId, "deny");
              }}
            >
              Deny
            </Button>
          </Group>
        ))}
        {host.inputs.map((request) => (
          <Group
            key={request.requestId}
            data-input={request.requestId}
            gap="xs"
            align="center"
            wrap="nowrap"
          >
            <Text span flex={1} miw={0} ff="monospace" fz="sm" className={styles.wrapAnywhere}>
              {request.server} asks: {request.message}
            </Text>
            {(["decline", "cancel"] as const).map((answer) => (
              <Button
                key={answer}
                size="xs"
                disabled={onInput === undefined}
                onClick={() => {
                  onInput?.(request.requestId, answer);
                }}
              >
                {answer === "decline" ? "Decline" : "Cancel"}
              </Button>
            ))}
          </Group>
        ))}
        {host.shown.length === 0 ? null : (
          <List id="host-shown" size="sm" c="dimmed" withPadding>
            {host.shown.map((text, index) => (
              <ListItem key={`${String(index)}:${text}`}>{text}</ListItem>
            ))}
          </List>
        )}
        <Button id="end-input" size="xs" disabled={host.ended} onClick={onEndInput}>
          End input
        </Button>
      </Stack>
    </Paper>
  );
}
