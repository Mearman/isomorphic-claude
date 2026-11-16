import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { describePlan, planStartUi } from "./plan.ts";
import type { Command } from "./plan.ts";

/** Starts a command as a child process, with its standard input closed. */
function start(command: Command): ChildProcess {
  return spawn(command.program, [...command.args], {
    env: { ...process.env, ...command.env },
    stdio: ["ignore", "inherit", "inherit"],
  });
}

const plan = planStartUi({
  root: path.resolve(import.meta.dirname, "../.."),
  env: process.env,
  argv: process.argv.slice(2),
});

if (plan.dryRun) {
  console.log(describePlan(plan));
} else {
  const children = [start(plan.forward), start(plan.server)];
  let stopping = false;

  /** Stops both children by their own process ids, once. */
  const stop = (code: number): void => {
    if (stopping) return;
    stopping = true;
    for (const child of children) child.kill();
    process.exitCode = code;
  };

  for (const child of children) {
    child.on("exit", (code) => {
      stop(code ?? 1);
    });
  }
  process.on("SIGINT", () => {
    stop(0);
  });
  process.on("SIGTERM", () => {
    stop(0);
  });
  console.log(
    `forward pid ${String(children[0]?.pid)}, server pid ${String(children[1]?.pid)}; stop with ctrl-c`,
  );
  console.log(`page: ${plan.url}`);
}
