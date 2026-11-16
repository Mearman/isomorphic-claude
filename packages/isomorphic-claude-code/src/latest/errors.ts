/** The stages of loading the newest Claude Code, in the order they run. */
export type LatestStage = "packument" | "download" | "extract" | "bundle" | "smoke";

/** Every stage in running order, for progress displays and exhaustive tests. */
export const LATEST_STAGES: readonly LatestStage[] = [
  "packument",
  "download",
  "extract",
  "bundle",
  "smoke",
];

/** A failure that already knows which stage it belongs to, so a step that runs several stages (extracting and bundling) can name the right one. */
export class StageError extends Error {
  override name = "StageError";

  /** The stage that failed. */
  readonly stage: LatestStage;

  /**
   * @param stage - The stage that failed.
   * @param message - What went wrong, never quoting the program's source.
   * @param options - The underlying error, kept as `cause`.
   */
  constructor(stage: LatestStage, message: string, options?: ErrorOptions) {
    super(message, options);
    this.stage = stage;
  }
}

/**
 * The text of a thrown value.
 * @param error - Anything that was thrown.
 * @returns The error's message, or the value as text.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
