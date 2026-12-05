import { useEffect, useRef, type ReactElement } from "react";
import { Box } from "@mantine/core";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { scrollPane } from "../page.css.ts";
import { TERMINAL_SIZE, type TerminalLink } from "../terminal-link.ts";

/** The properties of a {@link TerminalView}. */
export interface TerminalViewProps {
  /** The run's output and the way to its keys. */
  readonly link: TerminalLink;
}

/** The terminal of an interactive run: it draws what the process writes and sends it what is typed, including the terminal's own answers to the process's queries. */
export function TerminalView({ link }: TerminalViewProps): ReactElement {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = host.current;
    if (element === null) return undefined;
    // A line feed starts the next line at its first column, as a terminal's line discipline makes it (onlcr): a program that prints a plain line of text, such as `claude auth login`, writes no carriage return of its own.
    const terminal = new Terminal({
      cols: TERMINAL_SIZE.cols,
      rows: TERMINAL_SIZE.rows,
      convertEol: true,
    });
    terminal.open(element);
    const encoder = new TextEncoder();
    const typed = terminal.onData((data) => {
      link.input.send({ type: "input", data: encoder.encode(data) });
    });
    const stop = link.output.listen((data) => {
      terminal.write(data);
    });
    terminal.focus();

    return () => {
      stop();
      typed.dispose();
      terminal.dispose();
    };
  }, [link]);

  return <Box id="terminal" ref={host} className={scrollPane} />;
}
