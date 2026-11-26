import { REMOTE_EFFECT_COVERS } from "../remote-effect-covers.ts";
import { MACHINE_COVERS } from "../machine-cases.ts";
import { TERMINAL_COVERS } from "../terminal-covers.ts";
import { BATCH_0_CASES } from "./batch-0.ts";
import { BATCH_1_CASES } from "./batch-1.ts";
import { BATCH_2_CASES } from "./batch-2.ts";
import { BATCH_3_CASES } from "./batch-3.ts";
import { BATCH_4_CASES } from "./batch-4.ts";
import { BATCH_5_CASES } from "./batch-5.ts";
import { BATCH_6_CASES } from "./batch-6.ts";
import { BATCH_7_CASES } from "./batch-7.ts";
import { BATCH_8_CASES } from "./batch-8.ts";
import { CORE_CASES } from "./core.ts";
import { EXACT_MODE_CASES } from "./exact-mode.ts";
import { FIRST_PARTY_CASES } from "./first-party.ts";
import { MOCK_REPLY_CASES } from "./mock-replies.ts";
import { SIGN_IN_CASES } from "./sign-in.ts";
import { NODE_HTTP_CASES } from "./node-http.ts";
import { TELEMETRY_CASES } from "./telemetry.ts";
import { SDK_HOST_CASES } from "./sdk-host.ts";
import { STANDALONE_CASES } from "./standalone.ts";
import { TRIGGER_CASES } from "./triggers.ts";
import { WORKFLOW_CASES } from "./workflow.ts";
import { TERMINAL_CASES } from "../terminal-cases/cases.ts";
import type { EffectCase } from "./types.ts";

/** Every case that shows a supported name taking effect, in the order they run: the core cases first, then each batch file's. */
export const EFFECT_CASES: readonly EffectCase[] = [
  ...CORE_CASES,
  ...BATCH_0_CASES,
  ...BATCH_1_CASES,
  ...BATCH_2_CASES,
  ...BATCH_3_CASES,
  ...BATCH_4_CASES,
  ...BATCH_7_CASES,
  ...BATCH_8_CASES,
  ...BATCH_6_CASES,
  ...BATCH_5_CASES,
  ...EXACT_MODE_CASES,
  ...FIRST_PARTY_CASES,
  ...MOCK_REPLY_CASES,
  ...SIGN_IN_CASES,
  ...NODE_HTTP_CASES,
  ...TELEMETRY_CASES,
  ...SDK_HOST_CASES,
  ...TRIGGER_CASES,
  ...WORKFLOW_CASES,
  ...STANDALONE_CASES,
];

/** The names the end-to-end scripts show taking effect with checks of their own, which are not cases: two runs in one session, a run on the remote machine provider, or an interactive run at the page's terminal. */
export const SCRIPTED_COVERS: readonly string[] = [
  "--continue",
  "--fork-session",
  ...Object.values(REMOTE_EFFECT_COVERS),
  ...MACHINE_COVERS,
  ...Object.keys(TERMINAL_COVERS),
  ...TERMINAL_CASES.flatMap((terminalCase) =>
    terminalCase.kind === "effect" ? terminalCase.covers : [],
  ),
];
