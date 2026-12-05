import { useEffect, useRef, type ReactElement } from "react";
import { Box } from "@mantine/core";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { scrollPane } from "../page.css.ts";
import { TERMINAL_SIZE, type TerminalLink } from "../terminal-link.ts";
import {
  createWrappedUrlLinkProvider,
  extractSignInUrlFromOutput,
  isSafeBrowserUrl,
} from "../terminal-urls.ts";

const OUTPUT_SCAN_TAIL = 4096;

/** The properties of a {@link TerminalView}. */
export interface TerminalViewProps {
  /** The run's output and the way to its keys. */
  readonly link: TerminalLink;
  /** Called when terminal output prints an Anthropic/Claude sign-in URL. */
  readonly onSignInUrl?: (url: string) => void;
}

/** Opens a safe HTTP(S) terminal link in a new browser tab. */
function openTerminalUrl(url: string): void {
  if (isSafeBrowserUrl(url)) {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

/** The terminal of an interactive run: it draws what the process writes and sends it what is typed, including the terminal's own answers to the process's queries. */
export function TerminalView({ link, onSignInUrl }: TerminalViewProps): ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const signInHandler = useRef(onSignInUrl);

  useEffect(() => {
    signInHandler.current = onSignInUrl;
  }, [onSignInUrl]);

  useEffect(() => {
    const element = host.current;
    if (element === null) return undefined;
    // A line feed starts the next line at its first column, as a terminal's line discipline makes it (onlcr): a program that prints a plain line of text, such as `claude auth login`, writes no carriage return of its own.
    const terminal = new Terminal({
      cols: TERMINAL_SIZE.cols,
      rows: TERMINAL_SIZE.rows,
      convertEol: true,
      linkHandler: {
        activate: (_event, text) => {
          openTerminalUrl(text);
        },
      },
    });
    terminal.open(element);
    const linkProvider = terminal.registerLinkProvider(
      createWrappedUrlLinkProvider(terminal, openTerminalUrl),
    );
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let tail = "";
    let lastSignInUrl: string | undefined;
    const typed = terminal.onData((data) => {
      link.input.send({ type: "input", data: encoder.encode(data) });
    });
    const stop = link.output.listen((data) => {
      terminal.write(data);
      const chunk = decoder.decode(data, { stream: true });
      if (chunk !== "") {
        tail = `${tail}${chunk}`.slice(-OUTPUT_SCAN_TAIL);
        const signInUrl = extractSignInUrlFromOutput(tail);
        if (signInUrl !== undefined && signInUrl !== lastSignInUrl) {
          lastSignInUrl = signInUrl;
          signInHandler.current?.(signInUrl);
        }
      }
    });
    terminal.focus();

    return () => {
      stop();
      typed.dispose();
      linkProvider.dispose();
      terminal.dispose();
    };
  }, [link]);

  return <Box id="terminal" ref={host} className={scrollPane} flex={1} miw={0} />;
}
