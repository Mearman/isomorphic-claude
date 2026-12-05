import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright-core";
import { startHarness } from "../src/testing/browser-harness.ts";
import type { MockMessages } from "claude-runtime/testing/mock-server.ts";
import {
  finished,
  namingTabs,
  type Outcome,
  POLL_MS,
  STARTED_TIMEOUT_MS,
  textOf,
  waitForPage,
} from "./driver.ts";

/** The tags the gate looks for in the assertion names: what each one proves about the IndexedDB provider behind the page. */
const TAGS = {
  twoTabs: "[two-tabs-one-session]",
  seeWrites: "[tabs-see-each-others-writes]",
  separate: "[concurrent-sessions]",
  live: "[files-shared-during-a-run]",
  closed: "[tab-closed-other-continues]",
  reload: "[reload-resumes-session]",
  opfs: "[opfs-session-persists]",
} as const;

/** The assertions of the storage flow, in the order they run. `--list` prints these; a run that does not reach one reports it failed. */
export const ASSERTIONS: readonly string[] = [
  `${TAGS.twoTabs} two tabs of one session ran a message at the same time and both ended exit 0`,
  `${TAGS.twoTabs} each tab's transcript holds the turn of the other`,
  `${TAGS.seeWrites} a file one tab's run wrote shows in the other tab's file tree without a reload`,
  `${TAGS.separate} a second session ran at the same time and shares nothing with the first`,
  `${TAGS.closed} with one tab closed the other still runs a message and stores it`,
  `${TAGS.seeWrites} a tab opened after the others read the committed turn from storage`,
  `${TAGS.live} a tab shows a file another tab's run wrote while that run is still going`,
  `${TAGS.reload} a reloaded tab shows the transcript and files of the session`,
  `${TAGS.reload} the next message after the reload resumes the conversation`,
  `${TAGS.opfs} an OPFS session writes files through tools and survives a reload`,
  "the pages raised no errors",
];

/** The tool results the held mock lets through before it holds: all four of the tools script, the last of which writes b.txt. */
const HELD_AFTER = 4;

/** How long a tab may take to show what another tab wrote. */
const SYNC_TIMEOUT_MS = 60_000;

/** Points the page at the mock on `port` and sends `prompt`. */
async function send(page: Page, port: number, prompt: string): Promise<void> {
  await page.fill("#gateway", String(port));
  await page.fill("#prompt", prompt);
  await page.click("#run");
  await waitForPage(
    page,
    () => {
      const status = document.querySelector("#status")?.textContent.trim() ?? "";

      return status === "running" || status.startsWith("no exit");
    },
    "the run to start",
    STARTED_TIMEOUT_MS,
  );
  const status = await textOf(page, "status");
  if (status !== "running") {
    throw new Error(`the run did not start; the page showed status "${status}"`);
  }
}

/** Sends `prompt` and waits for the status of the run it starts. */
async function run(page: Page, port: number, prompt: string): Promise<string> {
  await send(page, port, prompt);

  return (await finished(page)).status;
}

/** What each page last showed while a wait polled it, so a failed check can say what was there. */
const latest = new Map<Page, string>();

/** The Messages requests of a mock that carry tools: the CLI's own turns. */
function turnsOf(mock: MockMessages): MockMessages["requests"] {
  return mock.requests.filter(
    (request) => request.toolCount > 0 && request.url.startsWith("/v1/messages"),
  );
}

/**
 * Drives the built page in one browser with several tabs: two tabs of session `s1`, one of session `s2`. Returns the outcome of each assertion; the harness is stopped before returning, even after an error.
 */
export async function runStorage(): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const check = (name: string, ok: boolean, detail: string): void => {
    outcomes.push({ name, ok, detail });
  };
  // The last mock walks the four tool calls and then holds its next reply, so its run is still going when a tab looks.
  const harness = await startHarness({
    mock: [
      "tools",
      "text",
      "text",
      "text",
      { script: "tools", holdAfterResults: HELD_AFTER },
      "tools",
    ],
  });
  try {
    const [tools, textB, textC, textD, held, opfsTools] = harness.mocks;
    if (
      tools === undefined ||
      textB === undefined ||
      textC === undefined ||
      textD === undefined ||
      held === undefined ||
      opfsTools === undefined
    ) {
      throw new Error("the harness started fewer mocks than asked");
    }
    const tabA = await harness.launchBrowser("?session=s1");
    const tabB = await tabA.openTab("?session=s1");
    const tabC = await tabA.openTab("?session=s2");
    const errors = [...tabA.errors, ...tabB.errors, ...tabC.errors];
    const pages = { a: tabA.page, b: tabB.page, c: tabC.page };
    const shown = async (page: Page, id: string): Promise<string> => textOf(page, id);
    // The pages' texts are polled through one function so a wait names what it saw.
    const poll = async (
      page: Page,
      id: string,
      parts: readonly string[],
      timeoutMs = SYNC_TIMEOUT_MS,
    ): Promise<boolean> => {
      const text = await shown(page, id);
      latest.set(page, text);
      if (parts.every((part) => text.includes(part))) return true;
      if (timeoutMs <= 0) return false;
      await sleep(POLL_MS);

      return poll(page, id, parts, timeoutMs - POLL_MS);
    };

    // Two tabs of one session and a tab of another run a message each at the same time.
    const [statusA, statusB, statusC] = await namingTabs(
      Promise.all([
        run(pages.a, tools.port, "from tab A"),
        run(pages.b, textB.port, "from tab B"),
        run(pages.c, textC.port, "from tab C"),
      ]),
      new Map(Object.entries(pages)),
    );
    check(
      `${TAGS.twoTabs} two tabs of one session ran a message at the same time and both ended exit 0`,
      statusA === "exit 0" && statusB === "exit 0",
      `A "${statusA}", B "${statusB}"`,
    );
    const aHasB = await poll(pages.a, "output", ["from tab A", "from tab B"]);
    const bHasA = await poll(pages.b, "output", ["from tab A", "from tab B"]);
    check(
      `${TAGS.twoTabs} each tab's transcript holds the turn of the other`,
      aHasB && bHasA,
      `A ${String(aHasB)}, B ${String(bHasA)}; B's transcript: ${JSON.stringify((latest.get(pages.b) ?? "").slice(-120))}`,
    );
    const bSeesFile = await poll(pages.b, "files", ["/work/b.txt"]);
    check(
      `${TAGS.seeWrites} a file one tab's run wrote shows in the other tab's file tree without a reload`,
      bSeesFile,
      JSON.stringify((latest.get(pages.b) ?? "").slice(0, 160)),
    );
    const cOutput = await shown(pages.c, "output");
    const cFiles = await shown(pages.c, "files");
    const aOutput = await shown(pages.a, "output");
    check(
      `${TAGS.separate} a second session ran at the same time and shares nothing with the first`,
      statusC === "exit 0" &&
        cOutput.includes("from tab C") &&
        !cOutput.includes("from tab A") &&
        !cFiles.includes("/work/b.txt") &&
        !aOutput.includes("from tab C"),
      `C "${statusC}", C files ${JSON.stringify(cFiles.slice(0, 80))}`,
    );

    // The first tab goes away; the second keeps working.
    await pages.a.close();
    const afterClose = await run(pages.b, textB.port, "after tab A closed");
    const bStored = await poll(pages.b, "output", ["after tab A closed"]);
    check(
      `${TAGS.closed} with one tab closed the other still runs a message and stores it`,
      afterClose === "exit 0" && bStored,
      `status "${afterClose}"`,
    );

    // A tab that opens the session now reads the stored turn: it is committed, so the reload below cannot race the save.
    const tabD = await tabA.openTab("?session=s1");
    errors.push(...tabD.errors);
    const stored = await poll(tabD.page, "output", ["after tab A closed"]);
    check(
      `${TAGS.seeWrites} a tab opened after the others read the committed turn from storage`,
      stored,
      JSON.stringify((latest.get(tabD.page) ?? "").slice(-120)),
    );
    await tabD.page.close();

    // A run on a session writes the session's files as it goes: a second tab shows the file while the run still waits for the model.
    const tabE = await tabA.openTab("?session=s3");
    const tabF = await tabA.openTab("?session=s3");
    errors.push(...tabE.errors, ...tabF.errors);
    await namingTabs(
      send(tabE.page, held.port, "from tab E"),
      new Map([
        ["E", tabE.page],
        ["F", tabF.page],
      ]),
    );
    const seenWhileRunning = await poll(tabF.page, "files", ["/work/b.txt"]);
    const statusDuring = await shown(tabE.page, "status");
    check(
      `${TAGS.live} a tab shows a file another tab's run wrote while that run is still going`,
      seenWhileRunning && statusDuring === "running",
      `F saw the file ${String(seenWhileRunning)}; E's status "${statusDuring}"`,
    );
    await tabE.page.click("#stop");
    await tabE.page.close();
    await tabF.page.close();

    // A reload shows the session again, and the next message resumes the conversation.
    await pages.b.reload();
    const restored = await poll(pages.b, "output", [
      "from tab A",
      "from tab B",
      "after tab A closed",
    ]);
    const filesBack = await poll(pages.b, "files", ["/work/b.txt"]);
    check(
      `${TAGS.reload} a reloaded tab shows the transcript and files of the session`,
      restored && filesBack,
      `transcript ${String(restored)}, files ${String(filesBack)}`,
    );
    const before = turnsOf(textD).length;
    const resumedStatus = await run(pages.b, textD.port, "after the reload");
    const request = turnsOf(textD).slice(before).at(0);
    check(
      `${TAGS.reload} the next message after the reload resumes the conversation`,
      resumedStatus === "exit 0" && request !== undefined && request.messageCount > 1,
      `status "${resumedStatus}", first request carried ${String(request?.messageCount)} messages`,
    );

    // An OPFS-backed session persists transcripts and tool writes across tabs and reloads.
    const tabOpfs = await tabA.openTab("?session=opfs1&storage=opfs");
    const tabOpfsPeer = await tabA.openTab("?session=opfs1&storage=opfs");
    errors.push(...tabOpfs.errors, ...tabOpfsPeer.errors);
    const opfsStatus = await run(tabOpfs.page, opfsTools.port, "from opfs");
    const opfsPeerTranscript = await poll(tabOpfsPeer.page, "output", ["from opfs"]);
    const opfsPeerFiles = await poll(tabOpfsPeer.page, "files", ["/work/b.txt"]);
    await tabOpfsPeer.page.close();
    await tabOpfs.page.reload();
    const opfsTranscriptAfterReload = await poll(tabOpfs.page, "output", ["from opfs"]);
    const opfsFilesAfterReload = await poll(tabOpfs.page, "files", ["/work/b.txt"]);
    check(
      `${TAGS.opfs} an OPFS session writes files through tools and survives a reload`,
      opfsStatus === "exit 0" &&
        opfsPeerTranscript &&
        opfsPeerFiles &&
        opfsTranscriptAfterReload &&
        opfsFilesAfterReload,
      `status "${opfsStatus}", peerTranscript ${String(opfsPeerTranscript)}, peerFiles ${String(opfsPeerFiles)}, transcript ${String(opfsTranscriptAfterReload)}, files ${String(opfsFilesAfterReload)}`,
    );
    await tabOpfs.page.close();

    check("the pages raised no errors", errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await harness.close();
  }

  return outcomes;
}
