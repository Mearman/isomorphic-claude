/**
 * The formatting engine of `printf`, shared by the builtin and the program: format specifiers with flags, width and precision, backslash escapes, and the reuse of the format while arguments remain.
 */
import { decodeAnsiC } from "./expansion.ts";

const SPECIFIER =
  /%(?<flags>[-+ #0]*)(?<width>\*|[0-9]+)?(?:\.(?<precision>\*|[0-9]+))?(?<type>[a-zA-Z%])/y;

/** The number an argument stands for: decimal, hex or octal text, or the code of a quoted character; 0 when it is not a number. */
function numberOf(argument: string | undefined): number {
  if (argument === undefined || argument === "") return 0;
  if (/^['"]/.test(argument)) return argument.charCodeAt(1) || 0;
  const value = /^[-+]?0[xX]/.test(argument)
    ? Number.parseInt(argument, 16)
    : /^[-+]?0[0-7]+$/.test(argument)
      ? Number.parseInt(argument, 8)
      : Number(argument);

  return Number.isNaN(value) ? 0 : value;
}

/** Pads `text` to `width` according to the flags. */
function pad(text: string, width: number, flags: string, numeric: boolean): string {
  if (text.length >= width) return text;
  if (flags.includes("-")) return text.padEnd(width);
  if (flags.includes("0") && numeric) {
    const sign = /^[-+ ]/.test(text) ? text.charAt(0) : "";

    return sign + text.slice(sign.length).padStart(width - sign.length, "0");
  }

  return text.padStart(width);
}

/** Formats one specifier for one argument. */
function formatOne(
  type: string,
  flags: string,
  width: number,
  precision: number | undefined,
  argument: string | undefined,
): string {
  let text: string;
  switch (type) {
    case "s":
      text = argument ?? "";
      if (precision !== undefined) text = text.slice(0, precision);

      return pad(text, width, flags, false);
    case "b":
      return pad(decodeAnsiC(argument ?? ""), width, flags, false);
    case "q":
      return pad(
        /^[A-Za-z0-9_./-]*$/.test(argument ?? "")
          ? (argument ?? "")
          : `'${(argument ?? "").replace(/'/g, "'\\''")}'`,
        width,
        flags,
        false,
      );
    case "c":
      return pad((argument ?? "").charAt(0), width, flags, false);
    case "d":
    case "i":
    case "u": {
      const value = Math.trunc(numberOf(argument));
      text = String(Math.abs(value));
      if (precision !== undefined) text = text.padStart(precision, "0");
      text = (value < 0 ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "") + text;

      return pad(text, width, flags, true);
    }
    case "o":
    case "x":
    case "X": {
      const value = Math.trunc(numberOf(argument));
      text = (value < 0 ? value >>> 0 : value).toString(type === "o" ? 8 : 16);
      if (type === "X") text = text.toUpperCase();
      if (flags.includes("#") && value !== 0)
        text = (type === "o" ? "0" : type === "x" ? "0x" : "0X") + text;

      return pad(text, width, flags, true);
    }
    case "f":
    case "F":
    case "e":
    case "E":
    case "g":
    case "G": {
      const value = numberOf(argument);
      const digits = precision ?? 6;
      if (type === "f" || type === "F") text = value.toFixed(digits);
      else if (type === "e" || type === "E")
        text = value.toExponential(digits).replace(/e([+-])(\d)$/, "e$10$2");
      else text = String(Number(value.toPrecision(digits || 1)));
      if (type === "E" || type === "G") text = text.toUpperCase();
      if (value >= 0 && flags.includes("+")) text = `+${text}`;

      return pad(text, width, flags, true);
    }
    default:
      return `%${type}`;
  }
}

/** The text `printf format arguments...` prints. */
export function formatPrintf(format: string, values: readonly string[]): string {
  let used = 0;
  let output = "";
  const next = (): string | undefined => values[used++];
  let before: number;
  do {
    before = used;
    let index = 0;
    while (index < format.length) {
      const char = format.charAt(index);
      if (char === "\\") {
        const escape = /^\\(?:c|[0-7]{1,3}|x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|.)/s.exec(
          format.slice(index),
        );
        const text = escape?.[0] ?? "\\";
        if (text === "\\c") return output;
        output += decodeAnsiC(
          /^\\[0-7]/.test(text) && !text.startsWith("\\0") ? `\\0${text.slice(1)}` : text,
        );
        index += text.length;
      } else if (char === "%") {
        SPECIFIER.lastIndex = index;
        const match = SPECIFIER.exec(format);
        if (match?.groups === undefined) {
          output += char;
          index++;
          continue;
        }
        const { flags = "", width, precision, type = "" } = match.groups;
        index += match[0].length;
        if (type === "%") {
          output += "%";
          continue;
        }
        const widthNumber = width === "*" ? numberOf(next()) : Number(width ?? 0);
        const precisionNumber =
          precision === "*"
            ? numberOf(next())
            : precision === undefined
              ? undefined
              : Number(precision);
        output += formatOne(type, flags, widthNumber, precisionNumber, next());
      } else {
        output += char;
        index++;
      }
    }
  } while (used > before && used < values.length);

  return output;
}
