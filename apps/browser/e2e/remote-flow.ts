/**
 * What the remote end-to-end run asks of the CLI: how each tool the CLI offers the model is classified, and the scripted conversation that calls every one that touches the agent's machine. The scripted calls are listed in order; the run reads each result by the name of its stage.
 */
import type { Step, StepContext } from "claude-runtime/testing/mock-server.ts";

/** Why a tool does not touch the agent's machine. */
export interface NoMachine {
  readonly kind: "none";
  readonly reason: string;
}

/** A tool whose job is to read, write or run something on the agent's machine, and so is called against it. */
export interface Machine {
  readonly kind: "machine";
}

/** How a tool is classified. */
export type ToolClass = Machine | NoMachine;

const machine: Machine = { kind: "machine" };
const none = (reason: string): NoMachine => ({ kind: "none", reason });

/**
 * Every tool name the CLI has offered, with whether it touches the agent's machine. A name the CLI offers that is not here fails the run, so a new release cannot add a tool unnoticed. A tool that does touch the machine is called by the flow below and must have an assertion of its own.
 */
export const TOOL_CLASSES: Readonly<Record<string, ToolClass>> = {
  Bash: machine,
  Read: machine,
  Write: machine,
  Edit: machine,
  Glob: machine,
  Grep: machine,
  NotebookEdit: machine,
  TaskStop: machine,
  Skill: machine,
  EnterWorktree: machine,
  ExitWorktree: machine,
  Monitor: machine,
  mcp__e2e__echo: machine,
  Agent: none("starts a subagent that runs the same tools in the CLI's own process"),
  ListAgents: none("lists the subagents the CLI process holds"),
  ReportFindings: none("hands a list the model wrote to the host UI"),
  ScheduleWakeup: none("a timer held by the CLI process"),
  ToolSearch: none("searches the tool list the CLI already holds"),
  Workflow: none("orchestrates subagents inside the CLI process"),
  DeferredToolPlaceholder: none("an internal marker, never called"),
  CronCreate: none("a schedule held by the CLI process for the session"),
  CronList: none("a schedule held by the CLI process for the session"),
  CronDelete: none("a schedule held by the CLI process for the session"),
  SendMessage: none("a message between agents of one session, held by the CLI process"),
  WebFetch: none(
    "an HTTP request the CLI process makes, not a call to the machine's files or programs",
  ),
  WebSearch: none("a request to the search service the CLI process makes"),
};

/** The names of the tools that touch the machine, in the order the flow calls them. */
export const MACHINE_TOOLS: readonly string[] = Object.entries(TOOL_CLASSES).flatMap(
  ([name, tool]) => (tool.kind === "machine" ? [name] : []),
);

/** How much a Bash command writes in the `large-output` stage: more than a provider keeps of a process's unread output, so the call only returns if the shim keeps reading it. */
export const LARGE_OUTPUT_BYTES = 8_388_608;
/** The line a `large-output` command prints after its output, to show it ran to the end. */
export const LARGE_OUTPUT_END = "large-output-finished";

/** The duration, in seconds, each long-running program the flow starts sleeps for: a number no other program uses, which `ps` shows in the command line, so a check can see whether one is left on the machine. */
export const MARKERS = {
  timeout: "sleep 60.1",
  stop: "sleep 60.2",
  background: "sleep 2.003",
} as const;

/** The pattern that finds the programs of every marker, for `pgrep` and `ps`. */
export const MARKER_PATTERN = "sleep (60\\.[12]|2\\.003)";

/** The file names the flow uses inside the working directory. */
export const FILES = {
  note: "c.txt",
  notebook: "n.ipynb",
  background: "bg.txt",
  shell: "b.txt",
  monitor: "m.txt",
} as const;

/** What the Monitor tool's command writes to its file and prints as its one event. */
export const MONITORED = "monitor-ran-on-the-agent";

/** The text the Write tool is asked to store. */
export const WRITTEN = "written-by-the-write-tool\n";
/** The name of the skill the flow creates and calls. */
export const SKILL = "e2e-skill";
/** The text the skill file holds, so a check can tell its body was read. */
export const SKILL_TEXT = "skill-body-from-the-agent-machine";
/** The name of the worktree the flow enters. */
export const WORKTREE = "e2e-tree";

/** One scripted tool call: its name, how it is made and what it is for. */
export interface Stage {
  readonly name: string;
  readonly step: (context: Readonly<StepContext>) => Step;
}

/** Whether the request offers the Monitor tool, at once or through `ToolSearch`; releases older than the tool offer none. */
function offersMonitor({ toolNames, deferredToolNames }: Readonly<StepContext>): boolean {
  return toolNames.includes("Monitor") || deferredToolNames.includes("Monitor");
}

/** The first match of `pattern` in the text of the result at `index`, or an empty string. */
function found(context: Readonly<StepContext>, index: number, pattern: Readonly<RegExp>): string {
  return pattern.exec(context.results[index]?.text ?? "")?.[1] ?? "";
}

/** A Bash call that prints how many programs on the machine carry `marker`, once what was signalled has had a moment to end. The bracket in the pattern keeps the count from including the call itself. */
function counting(marker: string): Step {
  return {
    tool: "Bash",
    input: {
      command: `sleep 0.5; pgrep -f '[${marker.slice(0, 1)}]${marker.slice(1).replaceAll(".", "[.]")}' | wc -l | tr -d ' '; true`,
      description: "count what is left running",
    },
  };
}

/** The scripted conversation, in order, over the working directory `work`. */
export function flow(work: string): readonly Stage[] {
  const at = (file: string): string => `${work}/${file}`;
  const stages: Stage[] = [
    {
      name: "load",
      step: (context) => ({
        tool: "ToolSearch",
        input: { query: `select:${context.deferredToolNames.join(",")}`, max_results: 20 },
      }),
    },
    { name: "read", step: () => ({ tool: "Read", input: { file_path: at("a.txt") } }) },
    {
      name: "write",
      step: () => ({ tool: "Write", input: { file_path: at(FILES.note), content: WRITTEN } }),
    },
    {
      name: "edit",
      step: () => ({
        tool: "Edit",
        input: { file_path: at("a.txt"), old_string: "alpha", new_string: "omega" },
      }),
    },
    { name: "glob", step: () => ({ tool: "Glob", input: { pattern: "*.txt", path: work } }) },
    {
      name: "grep",
      step: () => ({
        tool: "Grep",
        input: { pattern: "omega", path: work, output_mode: "content" },
      }),
    },
    {
      name: "bash",
      step: () => ({
        tool: "Bash",
        input: { command: `echo shim-ok > ${at(FILES.shell)}`, description: "write b.txt" },
      }),
    },
    {
      name: "read-notebook",
      step: () => ({ tool: "Read", input: { file_path: at(FILES.notebook) } }),
    },
    {
      name: "notebook",
      step: () => ({
        tool: "NotebookEdit",
        input: {
          notebook_path: at(FILES.notebook),
          cell_id: "c1",
          new_source: "print('edited-by-the-notebook-tool')",
          edit_mode: "replace",
        },
      }),
    },
    {
      name: "background",
      step: () => ({
        tool: "Bash",
        input: {
          command: `echo background-started; sleep 1; echo background-done > ${at(FILES.background)}; ${MARKERS.background}`,
          description: "run in the background",
          run_in_background: true,
        },
      }),
    },
    {
      name: "wait",
      step: () => ({
        tool: "Bash",
        input: {
          command: `n=0; while [ ! -f ${at(FILES.background)} ] && [ $n -lt 200 ]; do sleep 0.1; n=$((n+1)); done; cat ${at(FILES.background)}`,
          description: "wait for the background command",
        },
      }),
    },
    {
      name: "monitor",
      // A release without the Monitor tool is given a Bash call in its place, so the stages after it keep their positions.
      step: (context) =>
        offersMonitor(context)
          ? {
              tool: "Monitor",
              input: {
                command: `echo ${MONITORED} > ${at(FILES.monitor)}; echo ${MONITORED}`,
                description: "write m.txt and report it",
                timeout_ms: 30_000,
              },
            }
          : { tool: "Bash", input: { command: "true", description: "no Monitor tool" } },
    },
    {
      name: "wait-monitor",
      step: (context) => ({
        tool: "Bash",
        input: {
          command: offersMonitor(context)
            ? `n=0; while [ ! -s ${at(FILES.monitor)} ] && [ $n -lt 200 ]; do sleep 0.1; n=$((n+1)); done; cat ${at(FILES.monitor)}`
            : "true",
          description: "wait for the monitor's command",
        },
      }),
    },
    {
      name: "large-output",
      step: () => ({
        tool: "Bash",
        input: {
          command: `head -c ${String(LARGE_OUTPUT_BYTES)} /dev/zero | tr '\\0' x; echo; echo ${LARGE_OUTPUT_END}`,
          description: "write more output than the provider keeps unread",
        },
      }),
    },
    {
      name: "start-stop",
      step: () => ({
        tool: "Bash",
        input: {
          command: MARKERS.stop,
          description: "run until stopped",
          run_in_background: true,
        },
      }),
    },
    {
      name: "stop",
      step: (context) => ({
        tool: "TaskStop",
        input: { task_id: found(context, context.results.length - 1, /ID:\s*(\w+)/) },
      }),
    },
    { name: "check-stop", step: () => counting(MARKERS.stop) },
    { name: "skill", step: () => ({ tool: "Skill", input: { skill: SKILL } }) },
    {
      name: "enter-worktree",
      step: () => ({ tool: "EnterWorktree", input: { name: WORKTREE } }),
    },
    {
      name: "exit-worktree",
      step: () => ({ tool: "ExitWorktree", input: { action: "keep" } }),
    },
    { name: "mcp", step: () => ({ tool: "mcp__e2e__echo", input: { text: "ping" } }) },
  ];

  return stages;
}

/**
 * The stages of the timeout run: a foreground Bash command that outlives its timeout, then a count of what is left of it. They run in a CLI process of their own with background tasks turned off (`TIMEOUT_ENV`): a release that can move a command that outlives its timeout to the background does so, and the command then keeps running by design, so only with background tasks off does the CLI end it on its timeout, which is what the stage shows.
 */
export function timeoutFlow(): readonly Stage[] {
  return [
    {
      name: "timeout",
      step: () => ({
        tool: "Bash",
        input: {
          // A command that is only a sleep is refused by releases that send waits to Monitor, before it runs; one that does something first is a command the shell runs, which then outlives its timeout.
          command: `echo outliving-the-timeout; ${MARKERS.timeout}`,
          description: "outlive the timeout",
          timeout: 2000,
        },
      }),
    },
    {
      name: "check-timeout",
      step: () => counting(MARKERS.timeout),
    },
  ];
}

/** What the timeout run is given besides the main run's environment. */
export const TIMEOUT_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
};

/** The index of the stage called `name`. */
export function indexOf(stages: readonly Stage[], name: string): number {
  const index = stages.findIndex((stage) => stage.name === name);
  if (index < 0) throw new Error(`the flow has no stage called ${name}`);

  return index;
}
