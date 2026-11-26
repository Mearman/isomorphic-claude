import { describe, expect, it } from "vitest";
import { configDirOf, isHeldPath } from "./held.ts";

describe("the held sign-in files", () => {
  it("live in CLAUDE_CONFIG_DIR when the run sets it, else in .claude in the home", () => {
    expect(configDirOf(undefined, "/home/user")).toBe("/home/user/.claude");
    expect(configDirOf("", "/home/user")).toBe("/home/user/.claude");
    expect(configDirOf("/cfg/", "/home/user")).toBe("/cfg");
  });

  it("are the credentials file and the files beside it whose name starts with it, nothing else", () => {
    const dir = "/home/user/.claude";

    expect(isHeldPath(`${dir}/.credentials.json`, dir)).toBe(true);
    expect(isHeldPath(`${dir}/.credentials.json.tmp.12`, dir)).toBe(true);
    expect(isHeldPath(`${dir}/settings.json`, dir)).toBe(false);
    expect(isHeldPath(`${dir}/projects/.credentials.json`, dir)).toBe(false);
    expect(isHeldPath("/home/user/.credentials.json", dir)).toBe(false);
  });
});
