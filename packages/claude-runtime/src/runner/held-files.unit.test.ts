import { describe, expect, it } from "vitest";
import { runConformance } from "providers-contract/conformance.ts";
import { createMemoryProvider } from "provider-memory/memory-provider.ts";
import { heldLocations } from "../host/held.ts";
import { readHeldFiles, withHeldFiles } from "./held-files.ts";

const DIR = "/home/user/.claude";
const HELD = `${DIR}/.credentials.json`;
const LOCATIONS = heldLocations({}, "/home/user");
const PROFILE_TOKEN = "/home/user/.config/anthropic/credentials/probe.json";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A machine with a configuration directory, wrapped so its held files are in memory. */
async function machine(files: Readonly<Record<string, string>> = {}) {
  const base = createMemoryProvider();
  base.fs.mkdir({ path: DIR, recursive: true });
  base.fs.writeFile({ path: `${DIR}/settings.json`, data: encoder.encode("{}"), flag: "w" });

  return { base, held: await withHeldFiles(base.async, LOCATIONS, files) };
}

runConformance("a provider with held sign-in files", async () => {
  const { held } = await machine();
  await held.fs.mkdir({ path: "/conformance", recursive: true });

  return { provider: held, root: "/conformance" };
});

describe("withHeldFiles", () => {
  it("starts with the files it is given and never writes a held file to the machine", async () => {
    const { base, held } = await machine({ "claude/.credentials.json": "first" });

    expect(decoder.decode(await held.fs.readFile({ path: HELD }))).toBe("first");
    await held.fs.writeFile({ path: HELD, data: encoder.encode("second"), flag: "w" });

    expect(decoder.decode(await held.fs.readFile({ path: HELD }))).toBe("second");
    expect(() => base.fs.stat({ path: HELD, follow: true })).toThrow();
  });

  it("lists the held files with the machine's in the configuration directory", async () => {
    const { held } = await machine({ "claude/.credentials.json": "x" });

    expect((await held.fs.readdir({ path: DIR })).map(({ name }) => name).sort()).toEqual([
      ".credentials.json",
      "settings.json",
    ]);
  });

  it("keeps a write through a temporary file and a rename in memory, and moves a file renamed in out of the machine", async () => {
    const { base, held } = await machine();
    const temporary = `${HELD}.tmp.1`;
    const fd = await held.fs.open({ path: temporary, flags: "w" });
    await held.fs.write({ fd, data: encoder.encode("by descriptor"), position: null });
    expect((await held.fs.fstat({ fd })).size).toBe("by descriptor".length);
    await held.fs.close({ fd });
    await held.fs.rename({ from: temporary, to: HELD });

    expect(decoder.decode(await held.fs.readFile({ path: HELD }))).toBe("by descriptor");
    expect(base.fs.readdir({ path: DIR }).map(({ name }) => name)).toEqual(["settings.json"]);

    base.fs.writeFile({ path: "/work-copy", data: encoder.encode("moved"), flag: "w" });
    await held.fs.rename({ from: "/work-copy", to: HELD });

    expect(decoder.decode(await held.fs.readFile({ path: HELD }))).toBe("moved");
    expect(() => base.fs.stat({ path: "/work-copy", follow: true })).toThrow();
  });

  it("keeps a profile's cached token in memory, and lists the credentials directory the machine never made", async () => {
    const { base, held } = await machine();
    await held.fs.writeFile({ path: PROFILE_TOKEN, data: encoder.encode("cached"), flag: "w" });

    expect(
      (await held.fs.readdir({ path: "/home/user/.config/anthropic/credentials" })).map(
        ({ name }) => name,
      ),
    ).toEqual(["probe.json"]);
    expect(() => base.fs.stat({ path: PROFILE_TOKEN, follow: true })).toThrow();
  });

  it("drops the held files with their directory", async () => {
    const { held } = await machine({ "claude/.credentials.json": "x" });
    await held.fs.rm({ path: "/home/user", recursive: true, force: false });

    await expect(held.fs.readFile({ path: HELD })).rejects.toThrow();
  });
});

describe("readHeldFiles", () => {
  it("reads every held file by name, and nothing else of the directory", () => {
    const provider = createMemoryProvider();
    provider.fs.mkdir({ path: DIR, recursive: true });
    provider.fs.writeFile({ path: HELD, data: encoder.encode("token"), flag: "w" });
    provider.fs.writeFile({ path: `${DIR}/settings.json`, data: encoder.encode("{}"), flag: "w" });

    provider.fs.mkdir({ path: "/home/user/.config/anthropic/credentials", recursive: true });
    provider.fs.writeFile({ path: PROFILE_TOKEN, data: encoder.encode("cached"), flag: "w" });

    expect(readHeldFiles(provider.fs, LOCATIONS)).toEqual({
      "claude/.credentials.json": "token",
      "anthropic/probe.json": "cached",
    });
  });

  it("holds nothing when the directory is gone", () => {
    expect(readHeldFiles(createMemoryProvider().fs, LOCATIONS)).toEqual({});
  });
});
