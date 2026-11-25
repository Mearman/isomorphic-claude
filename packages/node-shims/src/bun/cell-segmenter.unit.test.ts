import { describe, expect, it } from "vitest";
import { CellSegmenter } from "./cell-segmenter.ts";

const RUN_SHIFT = 10;
const WIDTH_MASK = 255;
const TAB_FLAG = 256;
const WIDE = 2;
const BIDI_CONTROL: [number, number] = [8234, 8238];
const SCREEN = {
  widthMask: 3,
  narrow: 0,
  wide: 1,
  spacerTail: 2,
  spacerHead: 3,
  emptyCharIndex: 0,
  spacerCharIndex: 1,
  emptyWord: 0,
  tabWidth: 8,
};

/** Segments `text` into big enough arrays and returns the cells as `[grapheme, width, run, tab]`. */
function cellsOf(
  segmenter: CellSegmenter,
  text: string,
): { cells: [string, number, number, boolean][]; runs: number[] } {
  const cells = new Int32Array(64);
  const runs = new Int32Array(64);
  const count = segmenter.segment(text, cells, runs);

  return {
    cells: Array.from({ length: count }, (_, at) => {
      const second = cells[2 * at + 1] ?? 0;

      return [
        segmenter.graphemes[cells[2 * at] ?? 0] ?? "",
        second & WIDTH_MASK,
        second >>> RUN_SHIFT,
        (second & TAB_FLAG) !== 0,
      ];
    }),
    runs: Array.from(runs.subarray(0, 2 * (Math.max(...cellsRuns(cells, count)) + 1))),
  };
}

/** The run index of each of the first `count` cells. */
function cellsRuns(cells: Int32Array, count: number): number[] {
  return Array.from(
    { length: Math.max(count, 1) },
    (_, at) => (cells[2 * at + 1] ?? 0) >>> RUN_SHIFT,
  );
}

describe("CellSegmenter.segment", () => {
  it("splits text into grapheme clusters with their widths", () => {
    const { cells } = cellsOf(new CellSegmenter({ substitute: [] }), "a漢é");

    expect(cells.map(([grapheme, width]) => [grapheme, width])).toEqual([
      ["a", 1],
      ["漢", WIDE],
      ["é", 1],
    ]);
  });

  it("marks a tab and leaves its width to the renderer", () => {
    const { cells } = cellsOf(new CellSegmenter({ substitute: [], screen: SCREEN }), "a\tb");

    expect(cells.map(([, , , tab]) => tab)).toEqual([false, true, false]);
  });

  it("gives styled text a run of its own whose style key lists the escapes in force", () => {
    const segmenter = new CellSegmenter({ substitute: [] });
    const { cells, runs } = cellsOf(segmenter, "a\u001B[31mb\u001B[39mc");

    expect(cells.map(([grapheme, , run]) => [grapheme, run])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 0],
    ]);
    expect(segmenter.sgrKeys[runs[2] ?? 0]).toBe("\u001B[31m");
    expect(segmenter.sgrCloseKeys[runs[2] ?? 0]).toBe("\u001B[39m");
  });

  it("keeps several attributes together and clears one by its close code", () => {
    const segmenter = new CellSegmenter({ substitute: [] });
    const { cells, runs } = cellsOf(segmenter, "\u001B[1;4mx\u001B[24my\u001B[0mz");

    expect(cells.map(([, , run]) => run)).toEqual([1, 2, 0]);
    expect(segmenter.sgrKeys[runs[2] ?? 0]?.split("\u0000")).toEqual(["\u001B[1m", "\u001B[4m"]);
    expect(segmenter.sgrKeys[runs[4] ?? 0]).toBe("\u001B[1m");
  });

  it("records a true colour as one attribute closed by the default colour code", () => {
    const segmenter = new CellSegmenter({ substitute: [] });
    const { runs } = cellsOf(segmenter, "\u001B[38;2;10;20;30mx");

    expect(segmenter.sgrKeys[runs[2] ?? 0]).toBe("\u001B[38;2;10;20;30m");
    expect(segmenter.sgrCloseKeys[runs[2] ?? 0]).toBe("\u001B[39m");
  });

  it("records an OSC 8 hyperlink on the cells it covers", () => {
    const segmenter = new CellSegmenter({ substitute: [] });
    const { cells, runs } = cellsOf(
      segmenter,
      "a\u001B]8;;https://example.com\u0007b\u001B]8;;\u0007c",
    );

    expect(cells.map(([, , run]) => run)).toEqual([0, 1, 0]);
    expect(segmenter.uris[runs[3] ?? 0]).toBe("https://example.com");
  });

  it("leaves out the characters it was told not to paint", () => {
    const { cells } = cellsOf(new CellSegmenter({ substitute: [BIDI_CONTROL] }), "a‪b");

    expect(cells.map(([grapheme]) => grapheme)).toEqual(["a", "b"]);
  });

  it("reports the size it needs, writes nothing, and succeeds once the arrays are large enough", () => {
    const segmenter = new CellSegmenter({ substitute: [] });
    const small = new Int32Array(2);
    const smallRuns = new Int32Array(2);

    expect(segmenter.segment("abc", small, smallRuns)).toBe(-3);
    expect(Array.from(small)).toEqual([0, 0]);
    expect(segmenter.segment("abc", new Int32Array(6), new Int32Array(2))).toBe(3);
  });

  it("keeps the grapheme index stable across calls", () => {
    const segmenter = new CellSegmenter({ substitute: [] });
    const first = cellsOf(segmenter, "ab").cells;
    const second = cellsOf(segmenter, "ba").cells;

    expect(first.map(([grapheme]) => grapheme)).toEqual(["a", "b"]);
    expect(second.map(([grapheme]) => grapheme)).toEqual(["b", "a"]);
    expect(segmenter.graphemes.filter((grapheme) => grapheme === "a")).toHaveLength(1);
  });
});

describe("CellSegmenter.paint and setCell", () => {
  const COLUMNS = 6;
  const ROWS = 2;

  /** Segments `text`, paints it at (x, y) and returns the screen's cells as `[charIndex, word]` pairs, and the value `paint` returned. */
  function painted(
    text: string,
    x: number,
  ): { screen: [number, number][]; returned: number; graphemes: readonly string[] } {
    const segmenter = new CellSegmenter({ substitute: [], screen: SCREEN });
    const line = new Int32Array(64);
    const runs = new Int32Array(64);
    const count = segmenter.segment(text, line, runs);
    const charIndices = Int32Array.from(segmenter.graphemes, (_, at) => 100 + at);
    const words = Int32Array.from([0, 4 << 17, 8 << 17]);
    const cells = new Int32Array(2 * COLUMNS * ROWS);
    const returned = segmenter.paint(
      cells,
      COLUMNS,
      x,
      1,
      line,
      count,
      undefined,
      charIndices,
      words,
    );

    return {
      screen: Array.from({ length: COLUMNS * ROWS }, (_, at) => [
        cells[2 * at] ?? 0,
        cells[2 * at + 1] ?? 0,
      ]),
      returned,
      graphemes: segmenter.graphemes,
    };
  }

  it("writes each narrow grapheme into the row at its column, with the run's word", () => {
    const { screen, graphemes } = painted("a\u001B[31mb", 1);
    const row = screen.slice(COLUMNS);

    expect(row[1]).toEqual([100 + graphemes.indexOf("a"), 0]);
    expect(row[2]).toEqual([100 + graphemes.indexOf("b"), 4 << 17]);
    expect(screen.slice(0, COLUMNS).every(([char, word]) => char === 0 && word === 0)).toBe(true);
  });

  it("writes a wide grapheme and then the spacer for its second half", () => {
    const { screen, graphemes } = painted("漢", 0);

    expect(screen[COLUMNS]).toEqual([100 + graphemes.indexOf("漢"), SCREEN.wide]);
    expect(screen[COLUMNS + 1]).toEqual([SCREEN.spacerCharIndex, SCREEN.spacerTail]);
  });

  it("fills a tab to the next tab stop with empty cells", () => {
    const { screen } = painted("a\tb", 0);

    expect(
      screen.slice(COLUMNS + 1, COLUMNS + 6).every(([char]) => char === SCREEN.emptyCharIndex),
    ).toBe(true);
  });

  it("returns the end column and the written range, and clips at the right edge", () => {
    const { returned } = painted("abcdefgh", 2);

    expect(returned % 1_048_576).toBe(COLUMNS);
    expect(Math.floor(returned / 1_048_576) % 65_536).toBe(2);
    expect(Math.floor(returned / 68_719_476_736)).toBe(COLUMNS);
  });

  it("writes one cell and the spacer after a wide character with setCell", () => {
    const segmenter = new CellSegmenter({ substitute: [], screen: SCREEN });
    const cells = new Int32Array(2 * COLUMNS * ROWS);
    segmenter.setCell(cells, COLUMNS, 3, 0, 77, (5 << 17) | SCREEN.wide);

    expect(Array.from(cells.subarray(6, 10))).toEqual([
      77,
      (5 << 17) | SCREEN.wide,
      1,
      (5 << 17) | SCREEN.spacerTail,
    ]);
  });

  it("refuses to write without a screen description, and says why", () => {
    const segmenter = new CellSegmenter({ substitute: [] });

    expect(() => segmenter.setCell(new Int32Array(4), 2, 0, 0, 1, 0)).toThrow(
      "without a screen description",
    );
  });
});
