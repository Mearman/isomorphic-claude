/**
 * Shell patterns: the `*`, `?` and `[...]` of pathname expansion, `case` and `[[ ]]`, and the `${var#pattern}` family, turned into regular expressions.
 */

const SPECIAL = /[.+^${}()|\\/]/g;

/** The regular expression source for a shell pattern. A backslash makes the next character literal; `[` starts a class when a closing `]` follows. */
export function patternSource(
  pattern: string,
  options: Readonly<{ slashes: boolean }> = { slashes: false },
): string {
  let out = "";
  let index = 0;
  const any = options.slashes ? "[^/]" : "[\\s\\S]";
  while (index < pattern.length) {
    const char = pattern.charAt(index);
    if (char === "\\") {
      out += (pattern.charAt(index + 1) || "\\").replace(SPECIAL, "\\$&");
      index += 2;
    } else if (char === "*") {
      out += `${any}*`;
      index++;
    } else if (char === "?") {
      out += any;
      index++;
    } else if (char === "[") {
      const close = pattern.indexOf("]", index + 2);
      if (close < 0) {
        out += "\\[";
        index++;
      } else {
        let body = pattern.slice(index + 1, close);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        out += `[${body.replace(/\\/g, "\\\\")}]`;
        index = close + 1;
      }
    } else {
      out += char.replace(SPECIAL, "\\$&");
      index++;
    }
  }

  return out;
}

/** Whether the whole of `text` matches the shell `pattern`. */
export function matchesPattern(text: string, pattern: string): boolean {
  return new RegExp(`^${patternSource(pattern)}$`, "s").test(text);
}

/** Whether `pattern` contains an unescaped `*`, `?` or `[`, so pathname expansion applies. */
export function hasGlob(pattern: string): boolean {
  return /(^|[^\\])(\\\\)*[*?[]/.test(pattern);
}
