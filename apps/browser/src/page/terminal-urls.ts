import type { IBufferLine, ILink, ILinkProvider, Terminal } from "@xterm/xterm";
import { isAnthropicHost } from "claude-runtime/host/relay.ts";

const URL_PATTERN = /https?:\/\/[^\s"'<>()[\]]+/gu;
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/u;
const ESC_CODE = 0x1b;
const BEL_CODE = 0x07;
const ESC = String.fromCharCode(ESC_CODE);
const BEL = String.fromCharCode(BEL_CODE);
const ANSI_PATTERN = new RegExp(
  `${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|\\[[0-9;?]*[ -/]*[@-~]|[@-_])`,
  "gu",
);
const LINE_WRAP_JOIN = /(https?:\/\/[^\s"'<>()[\]]+)\n(?=[?&=%/_A-Za-z0-9~.:-]*[=&%/_?#-]|[?&])/gu;
const ONE_BASED = 1;
const MIN_LENGTH = 0;

/** Removes trailing sentence punctuation from a matched URL. */
function trimTrailingPunctuation(raw: string): string {
  return raw.replace(TRAILING_PUNCTUATION, "");
}

/** Whether `raw` parses as an `http:` or `https:` URL safe to open from the browser page. */
export function isSafeBrowserUrl(raw: string): boolean {
  try {
    const url = new URL(raw);

    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Whether `raw` looks like an Anthropic/Claude OAuth sign-in URL worth surfacing in a banner. */
export function isSignInUrl(raw: string): boolean {
  if (!isSafeBrowserUrl(raw)) return false;
  const parsed = new URL(raw);
  if (!isAnthropicHost(parsed.hostname)) return false;

  return (
    parsed.pathname.includes("oauth") ||
    parsed.pathname.includes("authorize") ||
    parsed.pathname.includes("login") ||
    parsed.searchParams.has("code_challenge") ||
    parsed.searchParams.has("client_id")
  );
}

/** Strips ANSI terminal escape sequences and normalises carriage returns. */
export function stripTerminalSequences(text: string): string {
  return text.replace(ANSI_PATTERN, "").replace(/\r\n?/gu, "\n");
}

/** Scans raw terminal output (including ANSI sequences and soft-wrapped OAuth URLs) for a sign-in URL. */
export function extractSignInUrlFromOutput(rawText: string): string | undefined {
  let clean = stripTerminalSequences(rawText);
  let collapsed = clean.replace(LINE_WRAP_JOIN, "$1");
  while (collapsed !== clean) {
    clean = collapsed;
    collapsed = clean.replace(LINE_WRAP_JOIN, "$1");
  }
  for (const match of collapsed.matchAll(URL_PATTERN)) {
    const candidate = trimTrailingPunctuation(match[0]);
    if (isSignInUrl(candidate)) return candidate;
  }

  return undefined;
}

interface LineSegment {
  readonly lineNumber: number;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

/** Resolves the contiguous wrapped logical line containing `oneBasedLine` and its row offsets. */
function collectWrappedLogicalLine(
  terminal: Readonly<Terminal>,
  oneBasedLine: number,
): readonly LineSegment[] {
  const buffer = terminal.buffer.active;
  const targetIndex = oneBasedLine - ONE_BASED;
  const targetLine = buffer.getLine(targetIndex);
  if (targetLine === undefined) return [];

  let first = targetIndex;
  while (first > MIN_LENGTH && buffer.getLine(first)?.isWrapped === true) {
    first -= ONE_BASED;
  }
  let last = targetIndex;
  while (buffer.getLine(last + ONE_BASED)?.isWrapped === true) {
    last += ONE_BASED;
  }

  const segments: LineSegment[] = [];
  let offset = 0;
  for (let index = first; index <= last; index += ONE_BASED) {
    const line: IBufferLine | undefined = buffer.getLine(index);
    if (line === undefined) break;
    const text = line.translateToString(true);
    const startOffset = offset;
    offset += text.length;
    segments.push({
      lineNumber: index + ONE_BASED,
      text,
      startOffset,
      endOffset: offset,
    });
  }

  return segments;
}

/** Maps a character span in a logical unwrapped string back to 1-based inclusive xterm buffer coordinates. */
function mapRange(
  segments: readonly LineSegment[],
  startOffset: number,
  endOffset: number,
): ILink["range"] | undefined {
  const startSeg = segments.find((seg) => seg.endOffset > startOffset);
  const endSeg = segments.find((seg) => seg.endOffset >= endOffset);
  if (startSeg === undefined || endSeg === undefined) return undefined;

  return {
    start: {
      x: startOffset - startSeg.startOffset + ONE_BASED,
      y: startSeg.lineNumber,
    },
    end: {
      x: endOffset - endSeg.startOffset,
      y: endSeg.lineNumber,
    },
  };
}

/** Creates an `@xterm/xterm` `ILinkProvider` supporting wrapped multi-line URLs and safe activation. */
export function createWrappedUrlLinkProvider(
  terminal: Readonly<Terminal>,
  activate: (url: string) => void,
): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const segments = collectWrappedLogicalLine(terminal, bufferLineNumber);
      if (segments.length === MIN_LENGTH) {
        callback(undefined);

        return;
      }
      const joined = segments.map((seg) => seg.text).join("");
      const links: ILink[] = [];
      for (const match of joined.matchAll(URL_PATTERN)) {
        const cleanUrl = trimTrailingPunctuation(match[0]);
        if (!isSafeBrowserUrl(cleanUrl)) continue;
        const startOffset = match.index;
        const endOffset = startOffset + cleanUrl.length;
        const range = mapRange(segments, startOffset, endOffset);
        if (range === undefined) continue;
        if (range.start.y <= bufferLineNumber && range.end.y >= bufferLineNumber) {
          links.push({
            range,
            text: cleanUrl,
            activate: (_event, text) => {
              if (isSafeBrowserUrl(text)) activate(text);
            },
          });
        }
      }
      callback(links.length === MIN_LENGTH ? undefined : links);
    },
  };
}
