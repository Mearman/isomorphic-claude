import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ReactElement } from "react";
import { fn } from "storybook/test";
import { STARTING_FILES, defaultOptions } from "isomorphic-claude-code/host/scenario.ts";
import type { Turn } from "../state.ts";
import {
  failedTurn,
  manyToolsTurn,
  plainReplyTurn,
  stoppedTurn,
  streamingTurn,
  toolCallTurn,
} from "../turns.fixtures.ts";
import { Composer } from "./Composer.tsx";
import { FileTree } from "./FileTree.tsx";
import { Header } from "./Header.tsx";
import { Options } from "./Options.tsx";
import { PageFrame, type PageFrameProps } from "./PageFrame.tsx";
import { RawOutput } from "./RawOutput.tsx";
import { Stop } from "./Stop.tsx";
import { Transcript } from "./Transcript.tsx";

/** What a page in one state shows. */
interface PageState {
  readonly status: string;
  readonly running: boolean;
  readonly turns: readonly Turn[];
  readonly draft: string;
}

/** The slots of a frame filled with the real chrome for one state, with handlers that do nothing. */
function slots({ status, running, turns, draft }: PageState): PageFrameProps {
  const stop: ReactElement = <Stop running={running} onStop={fn<() => void>()} />;

  return {
    header: <Header status={status} running={running} />,
    transcript: <Transcript turns={turns} running={running} />,
    files: <FileTree files={STARTING_FILES} />,
    composer: (
      <>
        <Composer
          draft={draft}
          running={running}
          onDraft={fn<(value: string) => void>()}
          onSend={fn<() => void>()}
          onReset={fn<() => void>()}
        >
          {stop}
        </Composer>
        <Options options={defaultOptions} onChange={fn<(key: string, value: string) => void>()} />
        <RawOutput turn={turns.at(-1)} />
      </>
    ),
  };
}

/** The layout grid that places the header, the transcript, the file tree and the composer; each story fills it with the page's real chrome in one state. */
const meta = {
  title: "Shell/PageFrame",
  component: PageFrame,
  parameters: { layout: "fullscreen" },
  args: slots({ status: "idle", running: false, turns: [], draft: "Read /work/a.txt" }),
} satisfies Meta<typeof PageFrame>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A page that has not been used. */
export const Idle: Story = {};

/** A message sent and text arriving. */
export const Running: Story = {
  args: slots({ status: "running", running: true, turns: [streamingTurn], draft: "" }),
};

/** A finished answer with a tool call. */
export const Answered: Story = {
  args: slots({
    status: "exit 0",
    running: false,
    turns: [plainReplyTurn, toolCallTurn],
    draft: "",
  }),
};

/** A long answer that makes the transcript scroll inside the frame. */
export const ManyToolCalls: Story = {
  args: slots({ status: "exit 0", running: false, turns: [manyToolsTurn], draft: "" }),
};

/** A run the person stopped. */
export const Stopped: Story = {
  args: slots({ status: "stopped", running: false, turns: [stoppedTurn], draft: "" }),
};

/** A run that failed. */
export const Failed: Story = {
  args: slots({
    status: "exit 1 (The gateway refused the connection)",
    running: false,
    turns: [failedTurn],
    draft: "Try again",
  }),
};
