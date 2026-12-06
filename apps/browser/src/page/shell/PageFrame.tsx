import type { ReactElement, ReactNode } from "react";
import { Box, Stack, Title } from "@mantine/core";
import * as styles from "../page.css.ts";

/** Maximum page width in pixels, matching the compact reading measure. */
const APP_MAX_WIDTH = 1180;
/** Heading level for the files sidebar title. */
const SIDE_HEADING_ORDER = 2;
/** Font weight for the uppercase files sidebar title. */
const SIDE_HEADING_WEIGHT = 600;
/** Vertical padding on the files sidebar so its heading aligns with the transcript pane. */
const SIDE_PADDING_Y = 4;

/** The properties of a {@link PageFrame}. */
export interface PageFrameProps {
  /** The title row across the top. */
  readonly header: ReactNode;
  /** The conversation, which takes the room that is left. */
  readonly transcript: ReactNode;
  /** The files the CLI sees, beside the conversation. */
  readonly files: ReactNode;
  /** The prompt, the options and the raw output, across the bottom. */
  readonly composer: ReactNode;
  /** Anything that is not drawn, such as the frame that hosts the process. */
  readonly children?: ReactNode;
}

/** The layout grid that places the header, the transcript, the file tree and the composer. */
export function PageFrame({
  header,
  transcript,
  files,
  composer,
  children,
}: PageFrameProps): ReactElement {
  return (
    <Box
      className={styles.appGrid}
      maw={APP_MAX_WIDTH}
      mx="auto"
      px="md"
      pt="sm"
      pb="md"
      h={{ base: "auto", sm: "100vh" }}
    >
      <Box className={styles.gridFullRow}>{header}</Box>
      {transcript}
      <Box component="aside" className={styles.scrollPane} miw={0} py={SIDE_PADDING_Y}>
        <Title
          order={SIDE_HEADING_ORDER}
          fz="xs"
          fw={SIDE_HEADING_WEIGHT}
          c="dimmed"
          tt="uppercase"
          lts="0.04em"
          mb="xs"
        >
          Files in /work
        </Title>
        {files}
      </Box>
      <Stack gap="xs" className={styles.gridFullRow}>
        {composer}
      </Stack>
      {children}
    </Box>
  );
}
