import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright-core";
import type { MockMessages, RequestSummary } from "claude-runtime/testing/mock-server.ts";
import { openAdvancedOptions, POLL_MS, textOf, waitForPage } from "./driver.ts";

/** How long the first screen of a run may take: the first run of a page also loads Claude Code. */
export const FIRST_SCREEN_TIMEOUT_MS = 900_000;
/** How long a later screen may take. */
export const SCREEN_TIMEOUT_MS = 120_000;
/** How long a dialog or the prompt is given to take a key before the next is sent. */
const KEY_PAUSE_MS = 500;
/** How long the screen is left to settle before it is read for a comparison. */
const SETTLE_MS = 1_500;
/** How often the screen is read again while waiting for it to hold still, and how many reads are made at most: a screen that never holds still, a spinner, is taken as it is. */
const STILL_POLL_MS = 300;
const STILL_POLLS = 20;

/** What the mock model ends a turn with: its text reply, or the reply after its scripted tool calls. */
export const REPLY = /scripted-reply-ok|scripted-tools-done/u;

/** The main prompt's footer, which no dialog has. */
export const PROMPT_FOOTER = /shift\+tab to cycle|\? for shortcuts|for agents/u;

/** A dialog the CLI shows before its prompt, and the keys that accept it. */
interface Dialog {
  readonly shows: RegExp;
  readonly keys: readonly string[];
}

/** The dialogs a run can show before its prompt, each answered once; the trust and key dialogs open on the refusal, so the answer is one step from it. */
const DIALOGS: readonly Dialog[] = [
  { shows: /Choose the text style/u, keys: ["Enter"] },
  { shows: /Press Enter to continue/u, keys: ["Enter"] },
  { shows: /use this API key/u, keys: ["ArrowUp", "Enter"] },
  { shows: /trust this folder/u, keys: ["ArrowDown", "Enter"] },
  { shows: /Bypass Permissions mode/u, keys: ["ArrowDown", "Enter"] },
  // A machine whose managed settings directory the run cannot read: the third answer continues without them.
  { shows: /Settings Error/u, keys: ["ArrowDown", "ArrowDown", "Enter"] },
  // Under TERM_PROGRAM=vscode the CLI offers to configure terminal keybindings before the prompt; Escape skips it.
  { shows: /Use Claude Code's terminal setup/u, keys: ["Escape"] },
];

/** One thing a person does at the terminal, after the run has reached its prompt. */
export type TerminalStep =
  /** Takes the focus from the terminal, as a person who looks elsewhere does, waits `ms` milliseconds, reads the screen as `capture` and gives the focus back: for what the program does while nobody is watching. */
  | { readonly kind: "away"; readonly ms: number; readonly capture: string }
  /** Waits `ms` milliseconds at the prompt: for what the program does on its own clock, such as noticing a changed file. */
  | { readonly kind: "pause"; readonly ms: number }
  /** Types a message, sends it, reads the screen as `capture` once `ms` milliseconds have passed, whatever is on it by then, and waits for the model's reply and the prompt: for what holds a drawing back. */
  | {
      readonly kind: "glance";
      readonly text: string;
      readonly ms: number;
      readonly capture: string;
    }
  /** Turns the mouse wheel over the terminal by `notches` notches, up when negative, and reads the screen as `capture`: for a program that scrolls its own view. */
  | { readonly kind: "wheel"; readonly notches: number; readonly capture: string }
  /** Types a message, sends it and waits for the model's reply to be drawn. */
  | { readonly kind: "message"; readonly text: string }
  /** Types text without sending it, waits for `waitFor` and reads the screen as `capture`, then takes the text back with Backspace. */
  | {
      readonly kind: "type";
      readonly text: string;
      readonly waitFor: RegExp;
      readonly capture: string;
    }
  /** Types a message and sends it, waits for `waitFor` (a reply, or a dialog the turn opens) and reads the screen as `capture`, then presses `then` (Escape when not given) and waits for the prompt. */
  | {
      readonly kind: "send";
      readonly text: string;
      readonly waitFor: RegExp;
      readonly capture: string;
      readonly then?: readonly string[];
      /** What to wait for after `then`, such as the reply of a turn the keys let go on. */
      readonly thenWaitFor?: RegExp;
    }
  /** Types text, presses `keys`, waits for `waitFor` and reads the screen as `capture`, then clears the prompt with Ctrl+U. */
  | {
      readonly kind: "keys";
      readonly text: string;
      readonly keys: readonly string[];
      readonly waitFor: RegExp;
      readonly capture: string;
    }
  /** Types a slash command and sends it, waits for `waitFor` and reads the screen as `capture`, then closes what it opened with Escape. */
  | {
      readonly kind: "command";
      readonly text: string;
      readonly waitFor: RegExp;
      readonly capture: string;
    }
  /** Types a slash command that ends the run (`/logout`), sends it, waits for the run to end and reads the screen as `capture`; it is the last step, as no `/exit` follows it. */
  | { readonly kind: "ends"; readonly text: string; readonly capture: string }
  /**
   * Types `text`, presses `keys`, waits for `shows`, and then does what a person's browser does with the sign-in address the screen shows (the first match of `link`, its first group, read across the screen's wrapped lines): opens it, and follows its redirect to the CLI's callback on this machine's loopback, under the callback's own host, as a browser does. Records how the callback answered as `<capture>-callback` (`answered <status>`, or `failed <reason>`), waits for `waitFor` (reading the screen as it is when that never shows), reads the screen as `capture` and leaves with Escape.
   */
  | {
      readonly kind: "follow";
      readonly text: string;
      readonly keys: readonly string[];
      readonly shows: RegExp;
      readonly link: RegExp;
      readonly waitFor: RegExp;
      readonly capture: string;
    };

/** What a terminal run did, for a case to read. */
export interface TerminalView {
  /** The screen as drawn at each named point: `first` when the run first drew a dialog, its prompt or the screen it stops at, `prompt` when it reached its prompt, each step's capture, and `exit` after it ended. */
  readonly screens: Readonly<Record<string, string>>;
  /** Everything the process wrote to its terminal, escape sequences included, decoded as text. */
  readonly tty: string;
  /** Every request the mock received during the run. */
  readonly requests: readonly Readonly<RequestSummary>[];
  /** The page's final status for the run. */
  readonly status: string;
  /** The page's file tree text after the run: every path under the working directory and what it holds. */
  readonly files: string;
}

/** The scroll distance, in CSS pixels, one notch of a mouse wheel reports. */
const WHEEL_NOTCH_PX = 100;

/** The text of the terminal's screen. */
export async function screenOf(page: Page): Promise<string> {
  return (await page.innerText("#terminal .xterm-rows")).replaceAll("\u00a0", " ");
}

/** Waits until the screen matches `shows` and returns it; the error of a wait that ends without it carries the screen. */
export async function waitForScreen(
  page: Page,
  shows: Readonly<RegExp>,
  timeoutMs = SCREEN_TIMEOUT_MS,
): Promise<string> {
  const poll = async (left: number): Promise<string> => {
    const screen = await screenOf(page);
    if (shows.test(screen)) return screen;
    if (left <= 0) {
      throw new Error(
        `the terminal never showed /${shows.source}/; status "${await textOf(page, "status")}", screen:\n${screen}`,
      );
    }
    await sleep(POLL_MS);

    return poll(left - POLL_MS);
  };

  return poll(timeoutMs);
}

/** The screen once two reads in a row agree: the program draws its header, its logo and its notices a moment apart, so a read made as one of them appeared is of a screen still being drawn, and two runs of one case read it at different points. */
export async function stillScreen(read: () => Promise<string>, from: string): Promise<string> {
  const poll = async (previous: string, left: number): Promise<string> => {
    await sleep(STILL_POLL_MS);
    const current = await read();
    if (current === previous || left <= 0) return current;

    return poll(current, left - 1);
  };

  return poll(from, STILL_POLLS);
}

/** Presses keys one at a time, leaving the program time to take each. */
export async function press(page: Page, keys: readonly string[]): Promise<void> {
  await keys.reduce(async (earlier, key) => {
    await earlier;
    await page.keyboard.press(key);
    await sleep(KEY_PAUSE_MS);
  }, Promise.resolve());
}

/** Answers whichever dialog is shown until the main prompt is; returns the dialogs it answered. */
export async function passDialogs(
  page: Page,
  {
    timeoutMs = SCREEN_TIMEOUT_MS,
    left = DIALOGS,
  }: Readonly<{ timeoutMs?: number; left?: readonly Dialog[] }> = {},
): Promise<string[]> {
  const waiting = new RegExp(
    [...left.map(({ shows }) => shows.source), PROMPT_FOOTER.source].join("|"),
    "u",
  );
  const screen = await waitForScreen(page, waiting, timeoutMs);
  const dialog = left.find(({ shows }) => shows.test(screen));
  if (dialog === undefined) return [];
  await sleep(KEY_PAUSE_MS);
  await press(page, dialog.keys);

  return [
    String(dialog.shows),
    ...(await passDialogs(page, { left: left.filter((other) => other !== dialog) })),
  ];
}

/** Starts keeping, in the page, every byte the runner frame writes to the terminal, so a run's escape sequences can be read and not only its drawn screen. */
export async function recordTerminalOutput(page: Page): Promise<void> {
  await page.evaluate(() => {
    const decoder = new TextDecoder();
    const record: { text: string } = { text: "" };
    Reflect.set(window, "terminalRecord", record);
    window.addEventListener("message", (event: MessageEvent<unknown>) => {
      const { data } = event;
      if (
        typeof data === "object" &&
        data !== null &&
        "type" in data &&
        data.type === "tty" &&
        "data" in data &&
        data.data instanceof Uint8Array
      ) {
        record.text += decoder.decode(data.data, { stream: true });
      }
    });
  });
}

/** The terminal output recorded since the last call, which starts the record again. */
async function takeTerminalOutput(page: Page): Promise<string> {
  return page.evaluate(() => {
    const holder: unknown = Reflect.get(window, "terminalRecord");
    if (typeof holder !== "object" || holder === null || !("text" in holder)) return "";
    const text = String(holder.text);
    Reflect.set(holder, "text", "");

    return text;
  });
}

/** The settings and steps of one terminal run. */
export interface TerminalRunSpec {
  /** The extra variables, one `NAME=value` per line. */
  readonly env?: string;
  /** The extra flags, as typed. */
  readonly flags?: string;
  /** What is done at the prompt, in order, before `/exit`. */
  readonly steps: readonly TerminalStep[];
  /** A screen the run shows in place of its prompt: the run is read there and stopped. */
  readonly stopAt?: RegExp | undefined;
  /** For a run whose first drawing may be held back: the screen is read as `first` this long after the terminal opens, whatever it holds, and the run is stopped. */
  readonly heldMs?: number | undefined;
  /** Set when the run ends on its own before any prompt: it is read once it has. */
  readonly exits?: boolean | undefined;
  /** Starts the run without first resetting the page's conversation and files, so what an earlier message wrote is there. */
  readonly keep?: boolean | undefined;
  /** Ends the run with the page's Stop button once its steps are done, in place of `/exit`: for a program that still has background work or a goal to meet, which `/exit` does not end at once. */
  readonly stops?: boolean | undefined;
  /** With `stopAt`, completes the sign-in the run waits at instead of stopping it, as the person's browser would (see `completeSignIn`), and reads the run once it ends. */
  readonly signIn?: Readonly<SignInSpec> | undefined;
}

/** How a case completes a sign-in the run waits at. */
export interface SignInSpec {
  /** The authorisation code the sign-in service hands back. */
  readonly code: string;
}

/** A sign-in address on a screen, its wrapped lines joined: the first `https` address with a `state` parameter. */
const SIGN_IN_LINK = /(https:\/\/\S+?[?&]state=[^&\s]+\S*)/u;

/**
 * Does the person's part of a sign-in the run waits at, as a browser that has signed in would: reads the address the screen shows and, when its `redirect_uri` is the CLI's own callback on this machine's loopback, sends the sign-in service's redirect there with `code` and the address's `state`; otherwise types `code#state` at the run's prompt for a pasted code, as the person would. Returns how the callback answered, or what was typed.
 */
async function completeSignIn(
  page: Page,
  screen: string,
  spec: Readonly<SignInSpec>,
): Promise<string> {
  const address = SIGN_IN_LINK.exec(screen.replaceAll("\n", ""))?.[1];
  if (address === undefined) return "failed: no sign-in address on the screen";
  const link = new URL(address);
  const state = link.searchParams.get("state") ?? "";
  const redirect = link.searchParams.get("redirect_uri");
  const callback = redirect === null ? undefined : new URL(redirect);
  if (callback !== undefined && ["localhost", "127.0.0.1"].includes(callback.hostname)) {
    callback.searchParams.set("code", spec.code);
    callback.searchParams.set("state", state);

    return visitLoopback(callback.href);
  }
  await page.keyboard.type(`${spec.code}#${state}`);
  await sleep(KEY_PAUSE_MS);
  await press(page, ["Enter"]);

  return "pasted";
}

/** Waits until the page says the run has ended. */
async function untilExited(page: Page): Promise<void> {
  await waitForPage(
    page,
    () => (document.querySelector("#status")?.textContent.trim() ?? "").startsWith("exit "),
    "the interactive run to exit",
    SCREEN_TIMEOUT_MS,
  );
}

/** Does one step at the prompt and waits for the prompt again; returns the screen the step reads, by its name, or nothing. */
async function takeStep(
  page: Page,
  step: Readonly<TerminalStep>,
): Promise<Readonly<Record<string, string>>> {
  if (step.kind === "pause") {
    await sleep(step.ms);

    return {};
  }
  if (step.kind === "away") {
    await page.locator("#terminal .xterm-helper-textarea").blur();
    await sleep(step.ms);
    const seen = { [step.capture]: await screenOf(page) };
    await page.focus("#terminal .xterm-helper-textarea");

    return seen;
  }
  if (step.kind === "wheel") {
    await page.hover("#terminal .xterm-screen");
    await Array.from({ length: Math.abs(step.notches) }).reduce<Promise<void>>(async (earlier) => {
      await earlier;
      await page.mouse.wheel(0, Math.sign(step.notches) * WHEEL_NOTCH_PX);
      await sleep(KEY_PAUSE_MS);
    }, Promise.resolve());
    await sleep(SETTLE_MS);

    return { [step.capture]: await stillScreen(async () => screenOf(page), await screenOf(page)) };
  }
  await page.keyboard.type(step.text);
  if (step.kind === "follow") return follow(page, step);
  if (step.kind === "ends") {
    await sleep(KEY_PAUSE_MS);
    await press(page, ["Enter"]);
    await untilExited(page);

    return { [step.capture]: await stillScreen(async () => screenOf(page), await screenOf(page)) };
  }
  if (step.kind === "glance") {
    await sleep(KEY_PAUSE_MS);
    await press(page, ["Enter"]);
    await sleep(step.ms);
    const seen = { [step.capture]: await screenOf(page) };
    await waitForScreen(page, REPLY);
    await waitForScreen(page, PROMPT_FOOTER);

    return seen;
  }
  if (step.kind === "message") {
    await sleep(KEY_PAUSE_MS);
    await press(page, ["Enter"]);
    await waitForScreen(page, REPLY);
    await waitForScreen(page, PROMPT_FOOTER);

    return {};
  }
  if (step.kind === "command" || step.kind === "send") {
    await sleep(KEY_PAUSE_MS);
    await press(page, ["Enter"]);
  }
  if (step.kind === "keys") {
    await sleep(KEY_PAUSE_MS);
    await press(page, step.keys);
  }
  await waitForScreen(page, step.waitFor);
  await sleep(SETTLE_MS);
  const read = {
    [step.capture]: await stillScreen(async () => screenOf(page), await screenOf(page)),
  };
  // Text typed and not sent is taken back a key at a time: Escape twice at the prompt opens the rewind picker.
  await press(page, keysAfter(step));
  if (step.kind === "send" && step.thenWaitFor !== undefined) {
    await waitForScreen(page, step.thenWaitFor);
  }
  await waitForScreen(page, PROMPT_FOOTER);

  return read;
}

/** How a callback on this machine's loopback answered a request for `address`, sent to 127.0.0.1 under the address's own host as a browser's request for `localhost` is. */
async function visitLoopback(address: string): Promise<string> {
  const target = new URL(address);

  return new Promise((resolve) => {
    const outgoing = http.request(
      {
        host: "127.0.0.1",
        port: Number(target.port),
        path: `${target.pathname}${target.search}`,
        headers: { host: target.host },
      },
      (reply) => {
        reply.resume();
        reply.on("end", () => {
          resolve(`answered ${String(reply.statusCode)}`);
        });
      },
    );
    outgoing.on("error", (error) => {
      resolve(`failed ${error.message}`);
    });
    outgoing.end();
  });
}

/** How long the prompt has to come back after the first Escape that leaves the dialog a sign-in followed. */
const FOLLOW_ESCAPE_MS = 3_000;

/** Does a `follow` step after its text is typed; see `TerminalStep`. */
async function follow(
  page: Page,
  step: Readonly<Extract<TerminalStep, { kind: "follow" }>>,
): Promise<Readonly<Record<string, string>>> {
  await sleep(KEY_PAUSE_MS);
  // The last key selects Authenticate in the server's view, which only takes it once the view is drawn: a slow machine draws it later than the keys before it are pressed.
  await press(page, step.keys.slice(0, -1));
  await waitForScreen(page, /Authenticate/u);
  await press(page, step.keys.slice(-1));
  const screen = await waitForScreen(page, step.shows);
  const address = step.link.exec(screen.replaceAll("\n", ""))?.[1];
  let callback = "failed: no sign-in address on the screen";
  if (address !== undefined) {
    const redirect = await fetch(address, { redirect: "manual" });
    const location = redirect.headers.get("location");
    callback =
      location === null
        ? `failed: the sign-in address answered ${String(redirect.status)} with no redirect`
        : await visitLoopback(location);
  }
  // A sign-in that never comes back to the CLI (the run without the setting under test can end so) leaves the screen as it is: what it shows is read either way, and the case decides.
  await waitForScreen(page, step.waitFor).catch(() => undefined);
  await sleep(SETTLE_MS);
  const read = {
    [step.capture]: await stillScreen(async () => screenOf(page), await screenOf(page)),
    [`${step.capture}-callback`]: callback,
  };
  // A dialog that closed itself once the sign-in came back leaves the prompt, where a second Escape would open the rewind picker: one Escape leaves a dialog still open, and a second only if the prompt has not come back.
  await press(page, ["Escape"]);
  const closed = await waitForScreen(page, PROMPT_FOOTER, FOLLOW_ESCAPE_MS).catch(() => undefined);
  if (closed === undefined) {
    await press(page, ["Escape"]);
    await waitForScreen(page, PROMPT_FOOTER);
  }

  return read;
}

/** The keys that leave what a step opened or typed, back at an empty prompt. */
function keysAfter(
  step: Readonly<
    Exclude<TerminalStep, { kind: "pause" | "away" | "follow" | "ends" | "wheel" | "glance" }>
  >,
): readonly string[] {
  if (step.kind === "type") return Array.from(step.text, () => "Backspace");
  if (step.kind === "keys") return ["Control+U"];
  if (step.kind === "send") return step.then ?? ["Escape"];

  return ["Escape"];
}

/** Clears the page's earlier conversation unless `spec` keeps it, starts an interactive run with `spec`'s settings, passes any dialog, does each step and ends the run with `/exit`; returns what it did. The page is left with the terminal mode on. */
export async function runAtTerminal(
  page: Page,
  mock: Pick<MockMessages, "requests">,
  spec: Readonly<TerminalRunSpec>,
  firstOfPage: boolean,
): Promise<TerminalView> {
  if (spec.keep !== true) await page.click("#reset");
  await openAdvancedOptions(page);
  await page.fill("#prompt", "");
  await page.fill("#flags", spec.flags ?? "");
  await page.fill("#env", spec.env ?? "");
  await takeTerminalOutput(page);
  const before = mock.requests.length;
  await page.click("#run");
  const screenTimeout = firstOfPage ? FIRST_SCREEN_TIMEOUT_MS : SCREEN_TIMEOUT_MS;
  if (spec.exits === true) {
    await waitForPage(
      page,
      () => (document.querySelector("#status")?.textContent.trim() ?? "").startsWith("exit "),
      "the run to end on its own",
      screenTimeout,
    );
    const screen =
      (await page.locator("#terminal .xterm-rows").count()) > 0 ? await screenOf(page) : "";

    return {
      screens: { first: screen, exit: screen },
      tty: await takeTerminalOutput(page),
      requests: mock.requests.slice(before),
      status: await textOf(page, "status"),
      files: await textOf(page, "files"),
    };
  }
  await page.waitForSelector("#terminal .xterm-rows", { timeout: screenTimeout });
  await page.focus("#terminal .xterm-helper-textarea");
  if (spec.heldMs !== undefined) {
    await sleep(spec.heldMs);
    const held = await screenOf(page);
    await page.click("#stop");

    return {
      screens: { first: held },
      tty: await takeTerminalOutput(page),
      requests: mock.requests.slice(before),
      status: await textOf(page, "status"),

      files: await textOf(page, "files"),
    };
  }
  const opening = new RegExp(
    [...DIALOGS.map(({ shows }) => shows.source), PROMPT_FOOTER.source, spec.stopAt?.source]
      .filter((source) => source !== undefined)
      .join("|"),
    "u",
  );
  const first = await stillScreen(
    async () => screenOf(page),
    await waitForScreen(page, opening, screenTimeout),
  );
  if (spec.stopAt !== undefined) {
    const stopped = await waitForScreen(page, spec.stopAt, screenTimeout);
    if (spec.signIn !== undefined) {
      const callback = await completeSignIn(page, stopped, spec.signIn);
      // A sign-in that does not complete leaves the run waiting: it is stopped once the wait is over, and read either way.
      await untilExited(page).catch(async () => page.click("#stop"));

      return {
        screens: { first: stopped, callback, exit: await screenOf(page) },
        tty: await takeTerminalOutput(page),
        requests: mock.requests.slice(before),
        status: await textOf(page, "status"),
        files: await textOf(page, "files"),
      };
    }
    await page.click("#stop");

    return {
      screens: { first: stopped },
      tty: await takeTerminalOutput(page),
      requests: mock.requests.slice(before),
      status: await textOf(page, "status"),
      files: await textOf(page, "files"),
    };
  }
  const dialogs = await passDialogs(page, { timeoutMs: screenTimeout });
  await sleep(SETTLE_MS);
  const prompt = await stillScreen(async () => screenOf(page), await screenOf(page));
  // When no dialog preceded the prompt, the opening screen is the prompt itself, so use the settled capture after SETTLE_MS to let asynchronous startup probes finish drawing.
  const opened = {
    first: dialogs.length === 0 ? prompt : first,
    prompt,
  };
  const read = await spec.steps.reduce<Promise<Readonly<Record<string, string>>>>(
    async (earlier, step) => ({ ...(await earlier), ...(await takeStep(page, step)) }),
    Promise.resolve(opened),
  );
  if (spec.stops === true) {
    await page.click("#stop");
  } else if (spec.steps.at(-1)?.kind !== "ends") {
    await page.keyboard.type("/exit");
    await sleep(KEY_PAUSE_MS);
    await press(page, ["Enter"]);
    await untilExited(page);
  }
  const screens = { ...read, exit: await screenOf(page) };

  return {
    screens,
    tty: await takeTerminalOutput(page),
    requests: mock.requests.slice(before),
    status: await textOf(page, "status"),
    files: await textOf(page, "files"),
  };
}
