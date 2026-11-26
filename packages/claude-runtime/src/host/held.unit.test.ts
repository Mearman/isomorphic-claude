import { describe, expect, it } from "vitest";
import { heldAt, heldEnv, heldLocations, heldPath } from "./held.ts";

const HOME = "/home/user";

describe("the held credentials", () => {
  it("live in the CLI's configuration directory and the Anthropic one's credentials, each moved by its variable", () => {
    expect(heldLocations({}, HOME).map(({ id, dir }) => [id, dir])).toEqual([
      ["claude", "/home/user/.claude"],
      ["anthropic", "/home/user/.config/anthropic/credentials"],
    ]);
    expect(
      heldLocations(
        { CLAUDE_CONFIG_DIR: "/cfg/", ANTHROPIC_CONFIG_DIR: "/anth", PATH: "/bin" },
        HOME,
      ).map(({ dir }) => dir),
    ).toEqual(["/cfg", "/anth/credentials"]);
    expect(heldEnv({ CLAUDE_CONFIG_DIR: "/cfg", PATH: "/bin" })).toEqual({
      CLAUDE_CONFIG_DIR: "/cfg",
    });
  });

  it("are the credentials file and the files beside it whose name starts with it, and every file of the profiles' credentials, nothing else", () => {
    const locations = heldLocations({}, HOME);

    expect(heldAt("/home/user/.claude/.credentials.json", locations)?.key).toBe(
      "claude/.credentials.json",
    );
    expect(heldAt("/home/user/.claude/.credentials.json.tmp.12", locations)?.key).toBe(
      "claude/.credentials.json.tmp.12",
    );
    expect(heldAt("/home/user/.config/anthropic/credentials/prod.json", locations)?.key).toBe(
      "anthropic/prod.json",
    );
    for (const path of [
      "/home/user/.claude/settings.json",
      "/home/user/.claude/projects/.credentials.json",
      "/home/user/.credentials.json",
      "/home/user/.config/anthropic/configs/prod.json",
    ]) {
      expect(heldAt(path, locations)).toBeUndefined();
    }
  });

  it("land by their held name on a machine whose home is elsewhere, and a name no location holds lands nowhere", () => {
    const elsewhere = heldLocations({}, "/srv/agent");

    expect(heldPath("claude/.credentials.json", elsewhere)).toBe(
      "/srv/agent/.claude/.credentials.json",
    );
    expect(heldPath("anthropic/prod.json", elsewhere)).toBe(
      "/srv/agent/.config/anthropic/credentials/prod.json",
    );
    for (const key of ["claude/settings.json", "anthropic/a/b.json", "other/x", "nothing"]) {
      expect(heldPath(key, elsewhere)).toBeUndefined();
    }
  });
});
