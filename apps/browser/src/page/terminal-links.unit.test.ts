import { describe, expect, it } from "vitest";
import { createTerminalLinks } from "./terminal-links.ts";

/** What a listener on `output` has received, as text. */
function heard(link: ReturnType<ReturnType<typeof createTerminalLinks>["of"]>): string {
  const decoder = new TextDecoder();
  let text = "";
  link.output.listen((bytes) => {
    text += decoder.decode(bytes);
  })();

  return text;
}

describe("the terminal links of a page's runs", () => {
  it("gives a run one link, however often it is asked for", () => {
    const links = createTerminalLinks();

    expect(links.of(3)).toBe(links.of(3));
    expect(links.of(3)).not.toBe(links.of(4));
  });

  it("keeps what a run wrote while no terminal listened, for the terminal drawn when its session is shown again", () => {
    const links = createTerminalLinks();
    const encoder = new TextEncoder();
    links.of(1).output.send(encoder.encode("written while parked "));
    links.of(2).output.send(encoder.encode("another run's"));
    links.of(1).output.send(encoder.encode("and later"));

    expect(heard(links.of(1))).toBe("written while parked and later");
    expect(heard(links.of(2))).toBe("another run's");
  });
});
