import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Anchor,
  Blockquote,
  Code,
  Divider,
  Group,
  List,
  ListItem,
  Paper,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { Button } from "./controls/Button.tsx";
import * as styles from "./page.css.ts";
import { isSafeBrowserUrl } from "./terminal-urls.ts";

/** Heading orders supported for ATX Markdown headings (`#` to `####`). */
type HeadingLevel = 1 | 2 | 3 | 4;

/** Heading level 3 constant to avoid magic numbers. */
const HEADING_LEVEL_3 = 3;
/** Heading level 4 constant to avoid magic numbers. */
const HEADING_LEVEL_4 = 4;
/** Font weight for bold text and headings. */
const HEADING_WEIGHT = 600;
/** Font weight for inline bold spans. */
const BOLD_WEIGHT = 700;
/** Minimum number of backticks that open a fenced code block. */
const MIN_FENCE_TICKS = 3;
/** Vertical padding on the fenced code block language/copy header bar. */
const CODE_HEADER_PADDING_Y = 4;
/** Duration in milliseconds before a copied label resets back to Copy. */
const COPY_RESET_MS = 2000;
/** Spacing between adjacent list items inside a rendered list. */
const LIST_ITEM_GAP = 4;
/** Character count of two-character inline markers such as `**` and `~~`. */
const PAIR_MARKER_LEN = 2;
/** Character count of triple-asterisk bold-italic markers `***`. */
const TRIPLE_MARKER_LEN = 3;
/** Heading font sizes mapped by ATX heading level. */
const HEADING_FONT_SIZE: Readonly<Record<HeadingLevel, "xl" | "lg" | "md" | "sm">> = {
  1: "xl",
  2: "lg",
  3: "md",
  4: "sm",
};

const FENCE_OPEN_PATTERN = /^\s{0,3}(`{3,})([^`]*)$/u;
const HEADING_PATTERN = /^\s{0,3}(#{1,4})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u;
const HR_PATTERN = /^\s{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const BLOCKQUOTE_PATTERN = /^\s{0,3}>[ \t]?(.*)$/u;
const UNORDERED_ITEM_PATTERN = /^(\s*)(?:[-*+])[ \t]+(.*)$/u;
const ORDERED_ITEM_PATTERN = /^(\s*)(\d+)\.[ \t]+(.*)$/u;
const MAX_TOP_LIST_INDENT = 3;
const WORD_CHAR_PATTERN = /[\p{L}\p{N}_]/u;
const WHITESPACE_PATTERN = /\s/u;
const ESCAPABLE_CHARS = new Set(["\\", "`", "*", "_", "[", "]", "~", ">", "#"]);
const SPECIAL_INLINE_CHARS = new Set(["\\", "`", "[", "*", "_", "~"]);

type InlineToken =
  | { readonly kind: "text"; readonly start: number; readonly text: string }
  | { readonly kind: "code"; readonly start: number; readonly text: string }
  | { readonly kind: "bold"; readonly start: number; readonly children: readonly InlineToken[] }
  | { readonly kind: "italic"; readonly start: number; readonly children: readonly InlineToken[] }
  | {
      readonly kind: "bold-italic";
      readonly start: number;
      readonly children: readonly InlineToken[];
    }
  | { readonly kind: "strike"; readonly start: number; readonly children: readonly InlineToken[] }
  | {
      readonly kind: "link";
      readonly start: number;
      readonly url: string;
      readonly children: readonly InlineToken[];
    }
  | {
      readonly kind: "plain-link";
      readonly start: number;
      readonly children: readonly InlineToken[];
    };

interface ListEntry {
  readonly line: number;
  readonly text: string;
  readonly children: readonly MarkdownBlock[];
}

type MarkdownBlock =
  | {
      readonly kind: "heading";
      readonly line: number;
      readonly level: HeadingLevel;
      readonly text: string;
    }
  | {
      readonly kind: "code";
      readonly line: number;
      readonly language: string;
      readonly code: string;
    }
  | { readonly kind: "hr"; readonly line: number }
  | {
      readonly kind: "blockquote";
      readonly line: number;
      readonly blocks: readonly MarkdownBlock[];
    }
  | {
      readonly kind: "list";
      readonly line: number;
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly ListEntry[];
    }
  | { readonly kind: "paragraph"; readonly line: number; readonly text: string };

/** Maps an ATX `#` prefix to a heading level in `1..4`. */
function toHeadingLevel(hashes: string): HeadingLevel {
  switch (hashes.length) {
    case 1:
      return 1;
    case 2:
      return 2;
    case HEADING_LEVEL_3:
      return HEADING_LEVEL_3;
    default:
      return HEADING_LEVEL_4;
  }
}

/** Counts consecutive identical characters starting at `pos`. */
function countRun(text: string, pos: number, char: string): number {
  let end = pos;
  while (end < text.length && text[end] === char) {
    end += 1;
  }

  return end - pos;
}

/** Advances past a backtick code span starting at `pos` when a closing run matches. */
function skipCodeSpan(text: string, pos: number): number | undefined {
  const ticks = countRun(text, pos, "`");
  let index = pos + ticks;
  while (index < text.length) {
    if (text[index] === "`") {
      const closing = countRun(text, index, "`");
      if (closing === ticks) return index + closing;
      index += closing;
      continue;
    }
    index += 1;
  }

  return undefined;
}

/** Finds a matching closing delimiter starting from `searchFrom`, skipping code spans and escapes. */
function findClosingDelimiter(
  text: string,
  searchFrom: number,
  delimiter: string,
  requireWordBoundary: boolean,
): number {
  let index = searchFrom;
  while (index <= text.length - delimiter.length) {
    const ch = text[index];
    if (ch === "\\") {
      index += PAIR_MARKER_LEN;
      continue;
    }
    if (ch === "`") {
      const afterCode = skipCodeSpan(text, index);
      index = afterCode ?? index + 1;
      continue;
    }
    if (isClosingMatch(text, index, delimiter, requireWordBoundary)) {
      return index;
    }
    index += 1;
  }

  return -1;
}

/** Checks whether `index` begins a valid closing delimiter token. */
function isClosingMatch(
  text: string,
  index: number,
  delimiter: string,
  requireWordBoundary: boolean,
): boolean {
  if (!text.startsWith(delimiter, index)) return false;
  const before = text[index - 1] ?? "";
  if (before === "" || WHITESPACE_PATTERN.test(before)) return false;
  if (delimiter.length === 1) {
    if (before === delimiter || text[index + 1] === delimiter) return false;
  }
  if (!requireWordBoundary) return true;
  const after = text[index + delimiter.length] ?? "";

  return after === "" || !WORD_CHAR_PATTERN.test(after);
}

/** Checks whether `pos` can open an inline emphasis or strikethrough span. */
function canOpenDelimiter(
  text: string,
  pos: number,
  delimiter: string,
  wordBound: boolean,
): boolean {
  if (!text.startsWith(delimiter, pos)) return false;
  const after = text[pos + delimiter.length] ?? "";
  if (after === "" || WHITESPACE_PATTERN.test(after)) return false;
  if (!wordBound) return true;
  const before = text[pos - 1] ?? "";

  return before === "" || !WORD_CHAR_PATTERN.test(before);
}

/** Extracts the raw destination URL from `[label](destination)`. */
function extractLinkUrl(rawDestination: string): string {
  const trimmed = rawDestination.trim();
  if (trimmed.startsWith("<")) {
    const endAngle = trimmed.indexOf(">");
    if (endAngle > 1) return trimmed.slice(1, endAngle);
  }

  return trimmed.split(/\s+/u)[0] ?? "";
}

/** Parses `[label](url)` starting at `pos`, or returns `undefined` when invalid. */
function tryParseLink(
  text: string,
  pos: number,
): { readonly token: InlineToken; readonly nextPos: number } | undefined {
  let depth = 1;
  let index = pos + 1;
  while (index < text.length && depth > 0) {
    const ch = text[index];
    if (ch === "\\") {
      index += PAIR_MARKER_LEN;
      continue;
    }
    if (ch === "`") {
      const afterCode = skipCodeSpan(text, index);
      index = afterCode ?? index + 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
    index += 1;
  }
  if (depth !== 0) return undefined;
  const closeBracket = index - 1;
  if (text[closeBracket + 1] !== "(") return undefined;

  const urlBounds = scanLinkDestination(text, closeBracket + PAIR_MARKER_LEN);
  if (urlBounds === undefined) return undefined;
  const label = text.slice(pos + 1, closeBracket);
  const url = extractLinkUrl(text.slice(closeBracket + PAIR_MARKER_LEN, urlBounds));
  const labelTokens =
    label === "" ? [{ kind: "text" as const, start: pos + 1, text: url }] : tokenizeInline(label);

  if (isSafeBrowserUrl(url)) {
    return {
      token: { kind: "link", start: pos, url, children: labelTokens },
      nextPos: urlBounds + 1,
    };
  }

  return {
    token: { kind: "plain-link", start: pos, children: labelTokens },
    nextPos: urlBounds + 1,
  };
}

/** Scans balanced parentheses inside a link destination starting after `(`. */
function scanLinkDestination(text: string, start: number): number | undefined {
  let parenDepth = 1;
  let index = start;
  while (index < text.length && parenDepth > 0) {
    const ch = text[index];
    if (ch === "\n") return undefined;
    if (ch === "\\") {
      index += PAIR_MARKER_LEN;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    index += 1;
  }

  return parenDepth === 0 ? index - 1 : undefined;
}

/** Tries to parse a delimited inline formatting span (`***`, `**`, `__`, `~~`, `*`, `_`). */
function tryParseFormatted(
  text: string,
  pos: number,
): { readonly token: InlineToken; readonly nextPos: number } | undefined {
  const candidates: readonly {
    readonly delimiter: string;
    readonly kind: "bold-italic" | "bold" | "strike" | "italic";
    readonly wordBound: boolean;
  }[] = [
    { delimiter: "***", kind: "bold-italic", wordBound: false },
    { delimiter: "**", kind: "bold", wordBound: false },
    { delimiter: "__", kind: "bold", wordBound: true },
    { delimiter: "~~", kind: "strike", wordBound: false },
    { delimiter: "*", kind: "italic", wordBound: false },
    { delimiter: "_", kind: "italic", wordBound: true },
  ];

  for (const candidate of candidates) {
    if (!canOpenDelimiter(text, pos, candidate.delimiter, candidate.wordBound)) continue;
    const innerStart = pos + candidate.delimiter.length;
    const close = findClosingDelimiter(text, innerStart, candidate.delimiter, candidate.wordBound);
    if (close > innerStart) {
      const inner = text.slice(innerStart, close);

      return {
        token: { kind: candidate.kind, start: pos, children: tokenizeInline(inner) },
        nextPos: close + candidate.delimiter.length,
      };
    }
  }

  return undefined;
}

/** Tokenises inline Markdown syntax safely into an AST without evaluating HTML. */
function tokenizeInline(text: string): readonly InlineToken[] {
  const tokens: InlineToken[] = [];
  const pushText = (start: number, piece: string): void => {
    const last = tokens.at(-1);
    if (last?.kind === "text") {
      tokens[tokens.length - 1] = { kind: "text", start: last.start, text: `${last.text}${piece}` };

      return;
    }
    tokens.push({ kind: "text", start, text: piece });
  };
  let pos = 0;

  while (pos < text.length) {
    const ch = text[pos] ?? "";
    if (ch === "\\") {
      const next = text[pos + 1] ?? "";
      if (ESCAPABLE_CHARS.has(next)) {
        pushText(pos, next);
        pos += PAIR_MARKER_LEN;
        continue;
      }
    }
    if (ch === "`") {
      const afterCode = skipCodeSpan(text, pos);
      if (afterCode !== undefined) {
        const ticks = countRun(text, pos, "`");
        tokens.push({ kind: "code", start: pos, text: text.slice(pos + ticks, afterCode - ticks) });
        pos = afterCode;
        continue;
      }
      const ticks = countRun(text, pos, "`");
      pushText(pos, text.slice(pos, pos + ticks));
      pos += ticks;
      continue;
    }
    if (ch === "[") {
      const link = tryParseLink(text, pos);
      if (link !== undefined) {
        tokens.push(link.token);
        pos = link.nextPos;
        continue;
      }
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const formatted = tryParseFormatted(text, pos);
      if (formatted !== undefined) {
        tokens.push(formatted.token);
        pos = formatted.nextPos;
        continue;
      }
    }

    let end = pos + 1;
    while (end < text.length && !SPECIAL_INLINE_CHARS.has(text[end] ?? "")) {
      end += 1;
    }
    pushText(pos, text.slice(pos, end));
    pos = end;
  }

  return tokens;
}

/** Whether `line` opens a block construct that interrupts an open paragraph. */
function startsBlock(line: string): boolean {
  return (
    FENCE_OPEN_PATTERN.test(line) ||
    HEADING_PATTERN.test(line) ||
    HR_PATTERN.test(line) ||
    BLOCKQUOTE_PATTERN.test(line) ||
    matchesListMarker(line, MAX_TOP_LIST_INDENT) !== undefined
  );
}

/** Checks whether `line` starts a list item within `maxIndent` leading spaces. */
function matchesListMarker(
  line: string,
  maxIndent: number,
):
  | {
      readonly ordered: boolean;
      readonly indent: number;
      readonly start: number;
      readonly text: string;
    }
  | undefined {
  if (HR_PATTERN.test(line)) return undefined;
  const orderedMatch = ORDERED_ITEM_PATTERN.exec(line);
  if (orderedMatch !== null) {
    const indent = (orderedMatch[1] ?? "").length;
    if (indent <= maxIndent) {
      return {
        ordered: true,
        indent,
        start: Number.parseInt(orderedMatch[2] ?? "1", 10),
        text: orderedMatch[3] ?? "",
      };
    }
  }
  const unorderedMatch = UNORDERED_ITEM_PATTERN.exec(line);
  if (unorderedMatch !== null) {
    const indent = (unorderedMatch[1] ?? "").length;
    if (indent <= maxIndent) {
      return { ordered: false, indent, start: 1, text: unorderedMatch[2] ?? "" };
    }
  }

  return undefined;
}

/** Parses a fenced code block starting at `startLine`, returning the block and next line index. */
function parseCodeFence(
  lines: readonly string[],
  startLine: number,
  match: RegExpExecArray,
): { readonly block: MarkdownBlock; readonly nextLine: number } {
  const fence = match[1] ?? "```";
  const language = (match[2] ?? "").trim();
  const minTicks = Math.max(MIN_FENCE_TICKS, fence.length);
  const closePattern = new RegExp(`^\\s{0,3}\`{${String(minTicks)},}\\s*$`, "u");
  const body: string[] = [];
  let cursor = startLine + 1;
  while (cursor < lines.length) {
    const current = lines[cursor] ?? "";
    if (closePattern.test(current)) {
      cursor += 1;
      break;
    }
    body.push(current);
    cursor += 1;
  }

  return {
    block: { kind: "code", line: startLine, language, code: body.join("\n") },
    nextLine: cursor,
  };
}

/** Parses a blockquote starting at `startLine`. */
function parseBlockquote(
  lines: readonly string[],
  startLine: number,
): { readonly block: MarkdownBlock; readonly nextLine: number } {
  const quoteLines: string[] = [];
  let cursor = startLine;
  while (cursor < lines.length) {
    const match = BLOCKQUOTE_PATTERN.exec(lines[cursor] ?? "");
    if (match === null) break;
    quoteLines.push(match[1] ?? "");
    cursor += 1;
  }

  return {
    block: { kind: "blockquote", line: startLine, blocks: parseBlocks(quoteLines.join("\n")) },
    nextLine: cursor,
  };
}

/** Strips up to `indent` leading whitespace characters from an indented sub-line. */
function stripIndent(line: string, indent: number): string {
  let stripped = 0;
  while (
    stripped < indent &&
    stripped < line.length &&
    (line[stripped] === " " || line[stripped] === "\t")
  ) {
    stripped += 1;
  }

  return line.slice(stripped);
}

/** Parses an ordered or unordered list (supporting indented nested lists) starting at `startLine`. */
function parseList(
  lines: readonly string[],
  startLine: number,
  first: {
    readonly ordered: boolean;
    readonly indent: number;
    readonly start: number;
    readonly text: string;
  },
): { readonly block: MarkdownBlock; readonly nextLine: number } {
  const items: ListEntry[] = [];
  let cursor = startLine;
  const maxMarkerIndent = first.indent + TRIPLE_MARKER_LEN;

  while (cursor < lines.length) {
    const marker = matchesListMarker(lines[cursor] ?? "", maxMarkerIndent);
    if (marker === undefined) break;
    if (marker.ordered !== first.ordered || marker.indent !== first.indent) break;
    const itemLine = cursor;
    let itemText = marker.text;
    cursor += 1;
    const subLines: string[] = [];

    while (cursor < lines.length) {
      const next = lines[cursor] ?? "";
      if (next.trim() === "") break;
      if (startsBlock(next)) {
        const subMarker = matchesListMarker(next, Number.POSITIVE_INFINITY);
        if (subMarker === undefined || subMarker.indent <= first.indent) break;
      }
      const stripped = stripIndent(next, first.indent + PAIR_MARKER_LEN);
      if (subLines.length === 0 && matchesListMarker(stripped, MAX_TOP_LIST_INDENT) === undefined) {
        itemText = `${itemText}\n${next.trim()}`;
      } else {
        subLines.push(stripped);
      }
      cursor += 1;
    }

    items.push({
      line: itemLine,
      text: itemText,
      children: subLines.length > 0 ? parseBlocks(subLines.join("\n")) : [],
    });
  }

  return {
    block: {
      kind: "list",
      line: startLine,
      ordered: first.ordered,
      start: first.start,
      items,
    },
    nextLine: cursor,
  };
}

/** Parses Markdown text into block AST nodes. */
function parseBlocks(source: string): readonly MarkdownBlock[] {
  const lines = source.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    const line = lines[cursor] ?? "";
    if (line.trim() === "") {
      cursor += 1;
      continue;
    }

    const fenceMatch = FENCE_OPEN_PATTERN.exec(line);
    if (fenceMatch !== null) {
      const parsed = parseCodeFence(lines, cursor, fenceMatch);
      blocks.push(parsed.block);
      cursor = parsed.nextLine;
      continue;
    }

    const headingMatch = HEADING_PATTERN.exec(line);
    if (headingMatch !== null) {
      blocks.push({
        kind: "heading",
        line: cursor,
        level: toHeadingLevel(headingMatch[1] ?? "#"),
        text: headingMatch[2] ?? "",
      });
      cursor += 1;
      continue;
    }

    if (HR_PATTERN.test(line)) {
      blocks.push({ kind: "hr", line: cursor });
      cursor += 1;
      continue;
    }

    if (BLOCKQUOTE_PATTERN.test(line)) {
      const parsed = parseBlockquote(lines, cursor);
      blocks.push(parsed.block);
      cursor = parsed.nextLine;
      continue;
    }

    const listMatch = matchesListMarker(line, MAX_TOP_LIST_INDENT);
    if (listMatch !== undefined) {
      const parsed = parseList(lines, cursor, listMatch);
      blocks.push(parsed.block);
      cursor = parsed.nextLine;
      continue;
    }

    const paragraphStart = cursor;
    const paragraphLines: string[] = [];
    while (cursor < lines.length) {
      const current = lines[cursor] ?? "";
      if (current.trim() === "" || (cursor > paragraphStart && startsBlock(current))) break;
      paragraphLines.push(current);
      cursor += 1;
    }
    blocks.push({ kind: "paragraph", line: paragraphStart, text: paragraphLines.join("\n") });
  }

  return blocks;
}

/** Renders inline AST tokens as safe React nodes. */
function renderInlineTokens(tokens: readonly InlineToken[]): readonly ReactNode[] {
  return tokens.map((token) => {
    const key = `${String(token.start)}:${token.kind}`;
    switch (token.kind) {
      case "text":
        return token.text;
      case "code":
        return <Code key={key}>{token.text}</Code>;
      case "bold":
        return (
          <Text key={key} component="strong" inherit fw={BOLD_WEIGHT}>
            {renderInlineTokens(token.children)}
          </Text>
        );
      case "italic":
        return (
          <Text key={key} component="em" inherit fs="italic">
            {renderInlineTokens(token.children)}
          </Text>
        );
      case "bold-italic":
        return (
          <Text key={key} component="strong" inherit fw={BOLD_WEIGHT} fs="italic">
            {renderInlineTokens(token.children)}
          </Text>
        );
      case "strike":
        return (
          <Text key={key} component="del" inherit td="line-through">
            {renderInlineTokens(token.children)}
          </Text>
        );
      case "link":
        return (
          <Anchor key={key} href={token.url} target="_blank" rel="noopener noreferrer" fz="inherit">
            {renderInlineTokens(token.children)}
          </Anchor>
        );
      case "plain-link":
        return (
          <Text key={key} span inherit>
            {renderInlineTokens(token.children)}
          </Text>
        );
      default:
        return token satisfies never;
    }
  });
}

/** Renders inline Markdown string directly into React nodes. */
function InlineMarkdown({ text }: Readonly<{ text: string }>): ReactElement {
  const tokens = useMemo(() => tokenizeInline(text), [text]);

  return <>{renderInlineTokens(tokens)}</>;
}

/** Fenced code block card with language label and clipboard copy toggle. */
function CodeBlock({
  language,
  code,
}: Readonly<{
  language: string;
  code: string;
}>): ReactElement {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const copyCode = (): void => {
    const clipboard: Clipboard | undefined =
      typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined) return;
    void Promise.resolve(clipboard.writeText(code)).then(
      () => {
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          setCopied(false);
        }, COPY_RESET_MS);
      },
      () => undefined,
    );
  };

  return (
    <Paper withBorder radius="sm">
      <Group justify="space-between" align="center" px="xs" py={CODE_HEADER_PADDING_Y}>
        <Text span size="xs" ff="monospace" c="dimmed">
          {language === "" ? "code" : language}
        </Text>
        <Button size="xs" variant="plain" onClick={copyCode}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </Group>
      <Divider />
      <Code block bg="transparent">
        {code}
      </Code>
    </Paper>
  );
}

/** Renders a parsed list of Markdown blocks. */
function BlockList({ blocks }: Readonly<{ blocks: readonly MarkdownBlock[] }>): ReactElement {
  return (
    <Stack gap="xs">
      {blocks.map((block) => {
        const key = `${String(block.line)}:${block.kind}`;
        switch (block.kind) {
          case "heading":
            return (
              <Title
                key={key}
                order={block.level}
                fz={HEADING_FONT_SIZE[block.level]}
                fw={HEADING_WEIGHT}
                lh="sm"
              >
                <InlineMarkdown text={block.text} />
              </Title>
            );
          case "code":
            return <CodeBlock key={key} language={block.language} code={block.code} />;
          case "hr":
            return <Divider key={key} />;
          case "blockquote":
            return (
              <Blockquote key={key} color="terracotta" py="xs" px="sm" icon={null}>
                <BlockList blocks={block.blocks} />
              </Blockquote>
            );
          case "list":
            return (
              <List
                key={key}
                type={block.ordered ? "ordered" : "unordered"}
                {...(block.ordered ? { start: block.start } : {})}
                size="md"
                spacing={LIST_ITEM_GAP}
                withPadding
              >
                {block.items.map((item) => (
                  <ListItem key={`${String(item.line)}:${item.text}`}>
                    <InlineMarkdown text={item.text} />
                    {item.children.length > 0 ? <BlockList blocks={item.children} /> : null}
                  </ListItem>
                ))}
              </List>
            );
          case "paragraph":
            return (
              <Text key={key} component="p" size="md" className={styles.preWrap} my={0}>
                <InlineMarkdown text={block.text} />
              </Text>
            );
          default:
            return block satisfies never;
        }
      })}
    </Stack>
  );
}

/** The properties of a {@link Markdown} block. */
export interface MarkdownProps {
  /** Safe Markdown text rendered without evaluating raw HTML. */
  readonly text: string;
}

/** Renders Markdown blocks using Mantine primitives and URL scheme validation. */
function MarkdownView({ text }: MarkdownProps): ReactElement {
  const blocks = useMemo(() => parseBlocks(text), [text]);

  return <BlockList blocks={blocks} />;
}

/** Zero-dependency safe Markdown renderer using Mantine primitives and URL scheme validation. */
export const Markdown = memo(MarkdownView);
