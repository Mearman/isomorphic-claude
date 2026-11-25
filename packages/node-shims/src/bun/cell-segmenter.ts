/**
 * A stand-in for the segmenter Claude Code's terminal renderer takes from Anthropic's own Bun build (`Bun.ant.CellSegmenter`), written in plain JavaScript so the interactive screen can run where that build does not exist.
 *
 * `segment` splits a line of text into grapheme clusters with their cell widths and records the styles and hyperlinks in force on each. The members that write the screen buffer (`setCell`, `paint`) are not provided, and throw when called, so a run that needs them fails at the first call and names it.
 */
import stringWidth from "string-width";

/** The bit position of the run index in a cell's second integer; the cell width sits below it. */
const RUN_SHIFT = 10;
/** The mask of the cell width in a cell's second integer. */
const WIDTH_MASK = 255;
/** Set in a cell's second integer for a tab, whose width depends on the column it starts in. */
const TAB_FLAG = 256;

const ESC = "\u001B";
const BELL = "\u0007";
const SGR_RESET = 0;
const HYPERLINK_OSC = "8";
/** The width a `Segmenter` of graphemes would measure for a character the shim cannot measure is taken from `string-width`. */
const NO_INDEX = 0;

/** A code point range, inclusive, that is not painted. */
export type SubstituteRange = readonly [first: number, last: number];

/** The renderer's description of its screen buffer: the width classes a cell's packed word carries in its low bits, the character indices of an empty cell and of the second half of a wide character, and the tab width. */
export interface ScreenDescription {
  readonly widthMask: number;
  readonly narrow: number;
  readonly wide: number;
  readonly spacerTail: number;
  readonly spacerHead: number;
  readonly emptyCharIndex: number;
  readonly spacerCharIndex: number;
  readonly emptyWord: number;
  readonly tabWidth: number;
}

/** What the renderer passes to the constructor. */
export interface CellSegmenterOptions {
  readonly ambiguousIsNarrow?: boolean;
  readonly substitute: readonly SubstituteRange[];
  readonly screen?: ScreenDescription | undefined;
}

/** The close code of each simple SGR attribute, by the code that opens it. */
const SIMPLE_CLOSE: Readonly<Record<number, number>> = {
  1: 22,
  2: 22,
  3: 23,
  4: 24,
  5: 25,
  7: 27,
  8: 28,
  9: 29,
};
const FOREGROUND_CLOSE = 39;
const BACKGROUND_CLOSE = 49;
const COLOUR_EXTENDED_FIRST = 38;
const COLOUR_EXTENDED_SECOND = 48;
const COLOUR_256 = 5;
const COLOUR_RGB = 2;
const RGB_PARAMETERS = 3;
const BASIC_FOREGROUND_FIRST = 30;
const BASIC_FOREGROUND_LAST = 37;
const BASIC_BACKGROUND_FIRST = 40;
const BASIC_BACKGROUND_LAST = 47;
const BRIGHT_FOREGROUND_FIRST = 90;
const BRIGHT_FOREGROUND_LAST = 97;
const BRIGHT_BACKGROUND_FIRST = 100;
const BRIGHT_BACKGROUND_LAST = 107;
const BASIC_FOREGROUND: SubstituteRange = [BASIC_FOREGROUND_FIRST, BASIC_FOREGROUND_LAST];
const BASIC_BACKGROUND: SubstituteRange = [BASIC_BACKGROUND_FIRST, BASIC_BACKGROUND_LAST];
const BRIGHT_FOREGROUND: SubstituteRange = [BRIGHT_FOREGROUND_FIRST, BRIGHT_FOREGROUND_LAST];
const BRIGHT_BACKGROUND: SubstituteRange = [BRIGHT_BACKGROUND_FIRST, BRIGHT_BACKGROUND_LAST];
const DEFAULT_FOREGROUND = 39;
const DEFAULT_BACKGROUND = 49;

/** Whether `code` lies in the inclusive `range`. */
function within(code: number, range: SubstituteRange): boolean {
  return code >= range[0] && code <= range[1];
}

/** One style attribute in force: the escape that sets it and the one that clears it. */
interface Attribute {
  readonly open: string;
  readonly close: string;
}

/** The escape sequence for a list of SGR parameters. */
function sgr(parameters: readonly number[]): string {
  return `${ESC}[${parameters.join(";")}m`;
}

/**
 * Reads the attributes one SGR sequence sets, and which closing codes it clears.
 * @param parameters - The numbers of the sequence; an empty list means a reset.
 * @param active - The attributes in force, by the code that closes them; changed in place.
 */
function applySgr(parameters: readonly number[], active: Map<string, Attribute>): void {
  const list = parameters.length === 0 ? [SGR_RESET] : parameters;
  let at = 0;
  while (at < list.length) {
    const code = list[at] ?? SGR_RESET;
    at += 1;
    if (code === SGR_RESET) {
      active.clear();
    } else if (code === COLOUR_EXTENDED_FIRST || code === COLOUR_EXTENDED_SECOND) {
      const mode = list[at];
      const length = mode === COLOUR_256 ? 1 : mode === COLOUR_RGB ? RGB_PARAMETERS : 0;
      const close = code === COLOUR_EXTENDED_FIRST ? FOREGROUND_CLOSE : BACKGROUND_CLOSE;
      if (length > 0 && mode !== undefined) {
        const open = sgr([code, mode, ...list.slice(at + 1, at + 1 + length)]);
        active.set(sgr([close]), { open, close: sgr([close]) });
      }
      at += 1 + length;
    } else if (within(code, BASIC_FOREGROUND) || within(code, BRIGHT_FOREGROUND)) {
      active.set(sgr([DEFAULT_FOREGROUND]), {
        open: sgr([code]),
        close: sgr([DEFAULT_FOREGROUND]),
      });
    } else if (within(code, BASIC_BACKGROUND) || within(code, BRIGHT_BACKGROUND)) {
      active.set(sgr([DEFAULT_BACKGROUND]), {
        open: sgr([code]),
        close: sgr([DEFAULT_BACKGROUND]),
      });
    } else if (SIMPLE_CLOSE[code] !== undefined) {
      const close = sgr([SIMPLE_CLOSE[code] ?? SGR_RESET]);
      active.set(`${close}:${String(code)}`, { open: sgr([code]), close });
    } else {
      // A closing code clears what it closes; any other code is not a style this segmenter tracks.
      const closing = sgr([code]);
      for (const key of [...active.keys()]) {
        if (active.get(key)?.close === closing) active.delete(key);
      }
    }
  }
}

/** The pieces of one position in a line: an escape that changes state, or a run of printable text. */
type Piece =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "sgr"; readonly parameters: readonly number[] }
  | { readonly kind: "link"; readonly uri: string }
  | { readonly kind: "other" };

const CSI = new RegExp(`^${ESC}\\[([0-9;:]*)([@-~])`, "u");
const OSC = new RegExp(`^${ESC}\\]([^${BELL}${ESC}]*)(?:${BELL}|${ESC}\\\\)`, "u");

/** The escape sequence or text run that starts `text`, and how many characters it takes. */
function nextPiece(text: string): { piece: Piece; length: number } {
  if (!text.startsWith(ESC)) {
    const end = text.indexOf(ESC);
    const run = end === -1 ? text : text.slice(0, end);

    return { piece: { kind: "text", text: run }, length: run.length };
  }
  const csi = CSI.exec(text);
  if (csi !== null) {
    const parameters = (csi[1] ?? "")
      .split(";")
      .filter((part) => part !== "")
      .map(Number);

    return {
      piece: csi[2] === "m" ? { kind: "sgr", parameters } : { kind: "other" },
      length: csi[0].length,
    };
  }
  const osc = OSC.exec(text);
  if (osc !== null) {
    const [kind, , ...rest] = (osc[1] ?? "").split(";");

    return {
      piece: kind === HYPERLINK_OSC ? { kind: "link", uri: rest.join(";") } : { kind: "other" },
      length: osc[0].length,
    };
  }

  return { piece: { kind: "other" }, length: ESC.length };
}

const COLUMN_SHIFT = 1_048_576;
const END_SHIFT = 68_719_476_736;

/** The value `paint` and `setCell` return: the end column, and the range of columns written as multiples of 2^20 and 2^36. */
function pack(first: number, last: number, end: number): number {
  return end + first * COLUMN_SHIFT + last * END_SHIFT;
}

/** The grapheme clusters of a string. */
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The segmenter the renderer constructs: grapheme, style and hyperlink tables that grow for the life of the object, and `segment`. */
export class CellSegmenter {
  readonly graphemes: string[] = [""];

  readonly sgrKeys: string[] = [""];

  readonly sgrCloseKeys: string[] = [""];

  readonly uris: string[] = [""];

  readonly #graphemeIndex = new Map<string, number>();

  readonly #sgrIndex = new Map<string, number>();

  readonly #uriIndex = new Map<string, number>();

  readonly #substitute: readonly SubstituteRange[];

  readonly #screen: ScreenDescription | undefined;

  constructor(options: CellSegmenterOptions) {
    this.#substitute = options.substitute;
    this.#screen = options.screen;
  }

  /** The table index of a grapheme, adding it on first sight. */
  #intern(grapheme: string): number {
    const known = this.#graphemeIndex.get(grapheme);
    if (known !== undefined) return known;
    this.graphemes.push(grapheme);
    this.#graphemeIndex.set(grapheme, this.graphemes.length - 1);

    return this.graphemes.length - 1;
  }

  /** The table index of the attributes in force, adding the combination on first sight. */
  #style(active: ReadonlyMap<string, Attribute>): number {
    if (active.size === 0) return NO_INDEX;
    const attributes = [...active.values()];
    const key = attributes.map((attribute) => attribute.open).join("\u0000");
    const known = this.#sgrIndex.get(key);
    if (known !== undefined) return known;
    this.sgrKeys.push(key);
    this.sgrCloseKeys.push(attributes.map((attribute) => attribute.close).join("\u0000"));
    this.#sgrIndex.set(key, this.sgrKeys.length - 1);

    return this.sgrKeys.length - 1;
  }

  /** The table index of a hyperlink target, adding it on first sight; an empty target is none. */
  #link(uri: string): number {
    if (uri === "") return NO_INDEX;
    const known = this.#uriIndex.get(uri);
    if (known !== undefined) return known;
    this.uris.push(uri);
    this.#uriIndex.set(uri, this.uris.length - 1);

    return this.uris.length - 1;
  }

  /** Whether a grapheme is one the renderer asked not to be painted. */
  #isSubstituted(grapheme: string): boolean {
    const code = grapheme.codePointAt(0) ?? 0;

    return this.#substitute.some((range) => within(code, range));
  }

  /**
   * Splits `text` into cells.
   * @param text - A line, which may carry SGR escapes and OSC 8 hyperlinks.
   * @param cells - Receives two integers per grapheme: its index in `graphemes`, and its cell width with the run index above `RUN_SHIFT` (`TAB_FLAG` set for a tab).
   * @param runs - Receives two integers per run: its index in `sgrKeys` and in `uris`; run 0 is the plain default.
   * @returns The number of graphemes, or minus the number needed when `cells` or `runs` is too small, in which case nothing is written.
   */
  segment(text: string, cells: Int32Array, runs: Int32Array): number {
    const found: { grapheme: number; width: number; tab: boolean; run: number }[] = [];
    const runKeys = new Map<string, number>([["0:0", 0]]);
    const runPairs: (readonly [number, number])[] = [[0, 0]];
    const active = new Map<string, Attribute>();
    let uri = "";
    let rest = text;
    while (rest !== "") {
      const { piece, length } = nextPiece(rest);
      rest = rest.slice(length);
      if (piece.kind === "sgr") applySgr(piece.parameters, active);
      else if (piece.kind === "link") uri = piece.uri;
      else if (piece.kind === "text") {
        for (const { segment: grapheme } of GRAPHEMES.segment(piece.text)) {
          if (this.#isSubstituted(grapheme)) continue;
          const pair: readonly [number, number] = [this.#style(active), this.#link(uri)];
          const key = pair.join(":");
          let run = runKeys.get(key);
          if (run === undefined) {
            run = runPairs.length;
            runKeys.set(key, run);
            runPairs.push(pair);
          }
          const tab = grapheme === "\t";
          found.push({
            grapheme: this.#intern(grapheme),
            width: tab ? 0 : Math.min(stringWidth(grapheme), WIDTH_MASK),
            tab,
            run,
          });
        }
      }
    }
    if (cells.length < 2 * found.length || runs.length < 2 * runPairs.length) {
      return -Math.max(found.length, runPairs.length);
    }
    cells.set(
      found.flatMap((cell) => [
        cell.grapheme,
        cell.width | (cell.tab ? TAB_FLAG : 0) | (cell.run << RUN_SHIFT),
      ]),
    );
    runs.set(runPairs.flatMap(([style, link]) => [style, link]));

    return found.length;
  }

  /**
   * Writes one cell of the screen buffer, and the trailing half of a wide character.
   * @param cells - The screen's integers, two per cell: the character index and the packed word.
   * @param width - The screen's width in cells.
   * @param x - The column.
   * @param y - The row.
   * @param charIndex - The renderer's index of the character.
   * @param word - The packed word: style, hyperlink and the width class in its low bits.
   * @returns The packed damage and end column, as `paint` returns them.
   */
  setCell(
    cells: Int32Array,
    width: number,
    x: number,
    y: number,
    charIndex: number,
    word: number,
  ): number {
    const screen = this.#requireScreen();
    const wide = (word & screen.widthMask) === screen.wide;
    const end = this.#writeAt({ cells, width }, { x, y }, [[charIndex, word]]);
    if (!wide) return pack(x, end, end);
    const tail = this.#writeAt({ cells, width }, { x: x + 1, y }, [
      [screen.spacerCharIndex, (word & ~screen.widthMask) | screen.spacerTail],
    ]);

    return pack(x, tail, tail);
  }

  /**
   * Writes the segmented line of the last `segment` call into the screen buffer.
   * @param cells - The screen's integers, two per cell.
   * @param width - The screen's width in cells.
   * @param x - The column to start in.
   * @param y - The row.
   * @param line - The segmented line's cells, as `segment` wrote them.
   * @param count - How many of `line`'s cells to write.
   * @param _unused - A slot the renderer leaves undefined.
   * @param charIndices - The renderer's index of each grapheme, by grapheme index.
   * @param words - The packed word of each run, by run index, without width class.
   * @returns The end column in the low 20 bits, the first column written times 2^20, and the column after the last written times 2^36.
   */
  paint(
    cells: Int32Array,
    width: number,
    x: number,
    y: number,
    line: Int32Array,
    count: number,
    _unused: undefined,
    charIndices: Int32Array,
    words: Int32Array,
  ): number {
    const screen = this.#requireScreen();
    const written: [number, number][] = [];
    let column = x;
    for (let at = 0; at < count; at += 1) {
      const second = line[2 * at + 1] ?? 0;
      const cellWidth = second & WIDTH_MASK;
      const word = words[second >>> RUN_SHIFT] ?? screen.emptyWord;
      const charIndex = charIndices[line[2 * at] ?? 0] ?? screen.emptyCharIndex;
      if ((second & TAB_FLAG) !== 0) {
        const fill = screen.tabWidth - (column % screen.tabWidth);
        for (let step = 0; step < fill; step += 1) {
          written.push([screen.emptyCharIndex, word | screen.narrow]);
        }
        column += fill;
      } else if (cellWidth === 1) {
        written.push([charIndex, word | screen.narrow]);
        column += 1;
      } else if (cellWidth > 1) {
        written.push(
          [charIndex, word | screen.wide],
          [screen.spacerCharIndex, word | screen.spacerTail],
        );
        column += cellWidth;
      }
    }
    const end = this.#writeAt({ cells, width }, { x, y }, written);

    return pack(x, end, end);
  }

  /** Writes `values` into the row from column `x`, clipped to the screen, and returns the column after the last one written. */
  #writeAt(
    target: { readonly cells: Int32Array; readonly width: number },
    at: { readonly x: number; readonly y: number },
    values: readonly (readonly [number, number])[],
  ): number {
    const { cells, width } = target;
    const { x, y } = at;
    const rows = Math.floor(cells.length / (2 * width));
    if (y < 0 || y >= rows) return x;
    let column = x;
    for (const [charIndex, word] of values) {
      if (column >= 0 && column < width) cells.set([charIndex, word], 2 * (y * width + column));
      column += 1;
    }

    return Math.min(column, width);
  }

  #requireScreen(): ScreenDescription {
    if (this.#screen === undefined) {
      throw new Error("Bun.ant.CellSegmenter was built without a screen description");
    }

    return this.#screen;
  }
}
