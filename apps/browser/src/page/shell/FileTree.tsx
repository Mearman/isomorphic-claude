import type { ReactElement } from "react";
import { Code, Divider, Paper, Stack, Text } from "@mantine/core";
import type { Files } from "claude-runtime/host/protocol.ts";

/** The prefix of the paths the page shows: the CLI's working directory. */
const WORK_PREFIX = "/work/";
/** Maximum height of each file preview before scrolling internally. */
const FILE_MAX_HEIGHT = 220;
/** Vertical padding around each file path header. */
const PATH_PADDING_Y = 4;

/** The properties of a {@link FileTree}. */
export interface FileTreeProps {
  readonly files: Files;
}

/** The files under /work with their content. The CLI's own records, which the page keeps for resuming, are not listed. */
export function FileTree({ files }: FileTreeProps): ReactElement {
  const shown = Object.entries(files)
    .filter(([path]) => path.startsWith(WORK_PREFIX))
    .sort(([left], [right]) => left.localeCompare(right));

  return (
    <Stack id="files" gap="xs">
      {shown.map(([path, text]) => (
        <Paper key={path} withBorder radius="md">
          <Text component="div" px="xs" py={PATH_PADDING_Y} ff="monospace" fz="xs" c="dimmed">
            {path}
          </Text>
          <Divider />
          <Code block mah={FILE_MAX_HEIGHT} bg="transparent">
            {text}
          </Code>
        </Paper>
      ))}
    </Stack>
  );
}
