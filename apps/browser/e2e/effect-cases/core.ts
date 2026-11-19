import { header, type EffectCase } from "./types.ts";

/** Cases that show a flag or variable acting through the model's request. */
export const CORE_CASES: readonly EffectCase[] = [
  {
    covers: ["--model"],
    flags: "--model probe-model-flag",
    shows: ({ request }) => (request?.body.model === "probe-model-flag" ? "model" : undefined),
  },
  {
    covers: ["CLAUDE_CODE_MAX_OUTPUT_TOKENS"],
    env: "CLAUDE_CODE_MAX_OUTPUT_TOKENS=1234",
    shows: ({ request }) => (request?.body.maxTokens === 1234 ? "max_tokens 1234" : undefined),
  },
  {
    covers: ["ANTHROPIC_CUSTOM_HEADERS"],
    env: "ANTHROPIC_CUSTOM_HEADERS=X-Probe: from-env",
    shows: ({ request }) =>
      header(request, "x-probe") === "from-env" ? "x-probe header" : undefined,
  },
  {
    covers: ["--append-system-prompt"],
    flags: "--append-system-prompt PROBE-APPENDED-TEXT",
    shows: ({ request }) =>
      request?.body.system.includes("PROBE-APPENDED-TEXT") === true
        ? "system includes it"
        : undefined,
  },
  {
    covers: ["--system-prompt"],
    flags: "--system-prompt PROBE-REPLACEMENT-TEXT",
    shows: ({ request }) =>
      request?.body.system.includes("PROBE-REPLACEMENT-TEXT") === true
        ? "system includes it"
        : undefined,
  },
  {
    covers: ["--disallowedTools"],
    flags: "--disallowedTools Bash",
    shows: ({ request }) =>
      request !== undefined && request.toolNames.length > 0 && !request.toolNames.includes("Bash")
        ? "Bash not offered"
        : undefined,
  },
  {
    covers: ["--tools"],
    flags: "--tools Read,Grep",
    shows: ({ request }) =>
      request?.toolNames
        .filter((name) => name !== "DeferredToolPlaceholder")
        .sort()
        .join(",") === "Grep,Read"
        ? "only Read and Grep offered"
        : undefined,
  },
  {
    covers: ["ANTHROPIC_BETAS"],
    env: "ANTHROPIC_BETAS=probe-beta-env",
    shows: ({ request }) =>
      header(request, "anthropic-beta").includes("probe-beta-env") ? "anthropic-beta" : undefined,
  },
];

/** Flags observed not to take effect, each with the request evidence that the run ignored it, which is what the manifest's reason for them rests on: when the CLI starts honouring one, its case fails and the manifest entry is reclassified. */
export const IGNORED_CASES: readonly EffectCase[] = [
  {
    covers: ["--betas"],
    flags: "--betas files-api-2025-04-14",
    shows: ({ request }) =>
      header(request, "anthropic-beta") !== "" &&
      !header(request, "anthropic-beta").includes("files-api-2025-04-14")
        ? "the beta was not sent"
        : undefined,
  },
];
