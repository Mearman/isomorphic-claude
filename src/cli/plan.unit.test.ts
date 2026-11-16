import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describePlan, planStartUi } from "./plan.ts";

const root = "/repo";

describe("planStartUi", () => {
  it("defaults to the forward on 18081 and the server on 18795", () => {
    const plan = planStartUi({ root, env: {}, argv: [] });
    expect(plan.forward).toEqual({
      program: "ssh",
      args: [
        "-o",
        "BatchMode=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-N",
        "-L",
        "127.0.0.1:18081:127.0.0.1:8081",
        "spark",
      ],
      env: {},
    });
    expect(plan.server).toEqual({
      program: "node",
      args: ["/repo/src/server/main.ts"],
      env: {
        PORT: "18795",
        HOST: "127.0.0.1",
        PAGE_DIR: "/repo/dist/page",
        BUNDLE_DIR: "/repo/dist",
      },
    });
    expect(plan.url).toBe("http://127.0.0.1:18795/");
    expect(plan.dryRun).toBe(false);
  });

  it("takes the ports from the environment and the dry run from the arguments", () => {
    const plan = planStartUi({
      root,
      env: { GATEWAY_LOCAL_PORT: "20000", PORT: "20001" },
      argv: ["--dry-run"],
    });
    expect(plan.forward.args).toContain("127.0.0.1:20000:127.0.0.1:8081");
    expect(plan.url).toBe("http://127.0.0.1:20001/");
    expect(plan.gatewayPort).toBe(20000);
    expect(plan.dryRun).toBe(true);
  });

  it("rejects a port outside the range the gateway proxy can reach", () => {
    expect(() => planStartUi({ root, env: { PORT: "80" }, argv: [] })).toThrow();
    expect(() => planStartUi({ root, env: { GATEWAY_LOCAL_PORT: "abc" }, argv: [] })).toThrow();
  });

  it("describes both commands and the page address", () => {
    const text = describePlan(planStartUi({ root, env: {}, argv: ["--dry-run"] }));
    expect(text.split("\n")).toEqual([
      "forward: ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -N -L 127.0.0.1:18081:127.0.0.1:8081 spark",
      "server:  env PORT=18795 HOST=127.0.0.1 PAGE_DIR=/repo/dist/page BUNDLE_DIR=/repo/dist node /repo/src/server/main.ts",
      "page:    http://127.0.0.1:18795/  (gateway port field: 18081)",
    ]);
  });
});

describe("start-ui --dry-run", () => {
  it("prints the plan and exits without starting anything", () => {
    const script = path.resolve(import.meta.dirname, "start-ui.ts");
    const stdout = execFileSync(process.execPath, [script, "--dry-run"], {
      env: {},
      encoding: "utf8",
    });
    expect(stdout).toContain("forward: ssh -o BatchMode=yes");
    expect(stdout).toContain("page:    http://127.0.0.1:18795/");
  });
});
