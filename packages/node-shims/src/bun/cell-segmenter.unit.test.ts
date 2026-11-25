import { describe, expect, it } from "vitest";
import { CellSegmenter } from "./cell-segmenter.ts";

const RUN_SHIFT = 10;
const WIDTH_MASK = 255;
const TAB_FLAG = 256;
const WIDE = 2;
const BIDI_CONTROL: [number, number] = [8234, 8238];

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
    const { cells } = cellsOf(
      new CellSegmenter({ substitute: [], screen: { tabWidth: 8 } }),
      "a\tb",
    );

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

  it("says plainly which members it does not provide", () => {
    const segmenter = new CellSegmenter({ substitute: [] });

    expect(() => segmenter.paint()).toThrow("paint is not available");
    expect(() => segmenter.setCell()).toThrow("setCell is not available");
  });
});
