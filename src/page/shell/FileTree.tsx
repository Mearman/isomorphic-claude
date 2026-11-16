import type { ReactElement } from "react";
import * as styles from "./files.css.ts";
import type { Files } from "isomorphic-claude-code/host/protocol.ts";

/** The prefix of the paths the page shows: the CLI's working directory. */
const WORK_PREFIX = "/work/";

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
    <div id="files">
      {shown.map(([path, text]) => (
        <div key={path} className={styles.file}>
          <div className={styles.path}>{path}</div>
          <pre className={styles.body}>{text}</pre>
        </div>
      ))}
    </div>
  );
}
