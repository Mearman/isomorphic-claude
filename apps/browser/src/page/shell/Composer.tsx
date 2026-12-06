import { useEffect, useRef, type ReactElement } from "react";
import { Box, Group, Paper } from "@mantine/core";
import { Button } from "../controls/Button.tsx";
import { TextAreaField } from "../controls/Field.tsx";

/** Minimum width in pixels for the prompt box before action buttons wrap onto a second line. */
const PROMPT_MIN_WIDTH = 240;
/** Flex grow factor so the prompt fills available horizontal space beside the action buttons. */
const PROMPT_FLEX = 1;

/** The properties of a {@link Composer}. */
export interface ComposerProps {
  readonly draft: string;
  /** Whether a process is running, which disables sending, unless it takes further messages, and starting a new chat. */
  readonly running: boolean;
  /** Whether the running process takes further messages, as one the page hosts as an SDK host does until its input ends. */
  readonly accepting?: boolean;
  /** Whether sending and starting a new chat wait for something else, such as the stored conversation being read. */
  readonly disabled?: boolean;
  readonly onDraft: (value: string) => void;
  readonly onSend: () => void;
  readonly onReset: () => void;
  /** Shown beside Send: the controls of the run, such as the one that stops it. */
  readonly children?: ReactElement | null;
}

/** The prompt box with Send and New chat. Enter sends and Shift+Enter adds a line. */
export function Composer({
  draft,
  running,
  accepting = false,
  disabled = false,
  onDraft,
  onSend,
  onReset,
  children,
}: ComposerProps): ReactElement {
  const prompt = useRef<HTMLTextAreaElement>(null);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) prompt.current?.focus();
    wasRunning.current = running;
  }, [running]);

  return (
    <Paper withBorder radius="md" p="xs">
      <Group align="flex-end" gap="xs" wrap="wrap">
        <Box miw={PROMPT_MIN_WIDTH} flex={PROMPT_FLEX}>
          <TextAreaField
            inputId="prompt"
            inputRef={prompt}
            aria-label="Prompt"
            placeholder="Ask Claude Code to read, search or change the files. Enter sends, Shift+Enter adds a line."
            value={draft}
            onChange={onDraft}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if ((!running || accepting) && !disabled) onSend();
            }}
          />
        </Box>
        <Button
          id="run"
          variant="primary"
          size="xs"
          disabled={(running && !accepting) || disabled}
          onClick={onSend}
        >
          Send
        </Button>
        {children}
        <Button id="reset" size="xs" disabled={running || disabled} onClick={onReset}>
          New chat
        </Button>
      </Group>
    </Paper>
  );
}
