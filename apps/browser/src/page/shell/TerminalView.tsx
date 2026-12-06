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
/** Minimum terminal column count when resizing to fit narrow containers. */
const MIN_TERMINAL_COLS = 40;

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

/** Measures `#terminal` against `.xterm-screen` cell size and forwards changed dimensions. */
function syncTerminalSize({
  element,
  entry,
  terminal,
  link,
}: Readonly<{
  element: HTMLElement;
  entry: ResizeObserverEntry | undefined;
  terminal: Terminal;
  link: TerminalLink;
}>): void {
  const containerWidth =
    entry !== undefined && entry.contentRect.width > 0
      ? entry.contentRect.width
      : element.clientWidth;
  const containerHeight =
    entry !== undefined && entry.contentRect.height > 0
      ? entry.contentRect.height
      : element.clientHeight;
  if (!(containerWidth > 0 && containerHeight > 0)) return;
  const screen = element.querySelector(".xterm-screen");
  if (screen === null) return;
  const screenWidth = screen.clientWidth;
  const screenHeight = screen.clientHeight;
  if (!(screenWidth > 0 && screenHeight > 0 && terminal.cols > 0 && terminal.rows > 0)) return;
  const cellWidth = screenWidth / terminal.cols;
  const cellHeight = screenHeight / terminal.rows;
  if (!(cellWidth > 0 && cellHeight > 0)) return;
  const cols = Math.max(MIN_TERMINAL_COLS, Math.floor(containerWidth / cellWidth));
  // Preserve at least TERMINAL_SIZE.rows (30) so TUI dialogs never clip off the top in shorter viewports; scrollPane scrolls overflow while taller monitors still expand.
  const rows = Math.max(TERMINAL_SIZE.rows, Math.floor(containerHeight / cellHeight));
  if (cols !== terminal.cols || rows !== terminal.rows) {
    terminal.resize(cols, rows);
    link.input.send({ type: "resize", cols, rows });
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
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver((entries) => {
            syncTerminalSize({ element, entry: entries[0], terminal, link });
          });
    observer?.observe(element);
    terminal.focus();

    return () => {
      observer?.disconnect();
      stop();
      typed.dispose();
      linkProvider.dispose();
      terminal.dispose();
    };
  }, [link]);

  return <Box id="terminal" ref={host} className={scrollPane} flex={1} miw={0} />;
}
