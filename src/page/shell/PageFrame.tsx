import type { ReactElement, ReactNode } from "react";
import * as layout from "./layout.css.ts";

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
    <div className={layout.app}>
      {header}
      {transcript}
      <aside className={layout.side}>
        <h2 className={layout.sideTitle}>Files in /work</h2>
        {files}
      </aside>
      <div className={layout.bottom}>{composer}</div>
      {children}
    </div>
  );
}
