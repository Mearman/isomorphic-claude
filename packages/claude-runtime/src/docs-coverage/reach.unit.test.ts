import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildScenario,
  defaultOptions,
  RESERVED_ENV,
  RESERVED_FLAGS,
  validateOptions,
} from "../host/scenario.ts";
import { manifestSchema } from "./coverage.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "../..");
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "../..");
const manifest = manifestSchema.parse(
  JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "env-vars-coverage.json"), "utf8")),
);

/** The scenario a message builds when the person adds `flags` and `env`, in the page's default mode or, with `exact`, in exact mode. */
function scenarioWith(
  flags: string,
  env: string,
  { exact = false }: Readonly<{ exact?: boolean }> = {},
): ReturnType<typeof buildScenario> {
  const checked = validateOptions({ ...defaultOptions, flags, env }, { exact });
  if (!checked.ok) throw new Error(checked.message);

  return buildScenario({
    prompt: "hi",
    options: checked.value,
    files: {},
    sessionId: null,
    origin: "http://127.0.0.1:5173",
    exact,
  });
}

const supportedEnv = Object.entries(manifest.envVars).filter(
  ([, entry]) => entry.status !== "unsupported",
);
const supportedFlags = Object.entries(manifest.flags).filter(
  ([, entry]) => entry.status !== "unsupported",
);

describe("environment variables the manifest says are supported", () => {
  it.each(supportedEnv.map(([name]) => name))(
    "%s reaches the CLI's environment as given",
    (name) => {
      expect(scenarioWith("", `${name}=value-from-the-page`).env[name]).toBe("value-from-the-page");
    },
  );
});

describe("flags the manifest says are supported", () => {
  it.each(supportedFlags.map(([name]) => name))(
    "%s reaches the CLI's arguments as given, in exact mode when the default mode owns it",
    (name) => {
      const { args } = scenarioWith(name, "", { exact: RESERVED_FLAGS.has(name) });

      expect(args.at(-1)).toBe(name);
    },
  );
});

describe("the run the runner starts", () => {
  // The recorded limits of names that act only on the interactive interface rest on this: a runner that starts the CLI without -p has to examine them again.
  it("is a print run, with no interactive interface", () => {
    expect(scenarioWith("", "").args).toContain("-p");
  });
});

describe("names the page owns", () => {
  it.each([...RESERVED_FLAGS])(
    "%s is refused as an extra flag in the default mode and reaches the arguments as given in exact mode",
    (name) => {
      expect(validateOptions({ ...defaultOptions, flags: name }).ok).toBe(false);
      expect(scenarioWith(name, "", { exact: true }).args).toEqual(["hi", name]);
    },
  );

  it.each([...RESERVED_ENV])(
    "%s is refused as an extra variable and the manifest records it unsupported",
    (name) => {
      expect(validateOptions({ ...defaultOptions, env: `${name}=x` }).ok).toBe(false);
      expect(manifest.envVars[name]?.status).toBe("unsupported");
    },
  );
});

describe("the manifest", () => {
  const entries = [...Object.entries(manifest.envVars), ...Object.entries(manifest.flags)];

  it("names a test file that exists for every supported entry", () => {
    const missing = entries.flatMap(([name, entry]) => {
      if (entry.status === "unsupported") return [];
      const file = path.join(REPO_ROOT, entry.test.split("#", 1)[0] ?? "");

      return (() => {
        try {
          readFileSync(file);

          return [];
        } catch {
          return [name];
        }
      })();
    });

    expect(missing).toEqual([]);
  });

  it("gives a reason for every unsupported entry", () => {
    expect(
      entries.filter(([, entry]) => entry.status === "unsupported" && entry.reason.trim() === ""),
    ).toEqual([]);
  });
});
