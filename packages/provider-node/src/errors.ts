/**
 * Node's errors as the contract's: a system error carries a `code`, and a code the contract names becomes a `ProviderError` of that code; any other becomes an `EIO` that says what it was.
 */
import {
  ERROR_CODES,
  ProviderError,
  isProviderError,
  providerError,
} from "providers-contract/errors.ts";
import type { ErrorCode } from "providers-contract/errors.ts";

/** Whether a string is one of the contract's codes. */
function isErrorCode(value: unknown): value is ErrorCode {
  return ERROR_CODES.some((code) => code === value);
}

/** Node codes that name a POSIX condition under another name. */
const ALIASES: Readonly<Record<string, ErrorCode>> = { ERR_FS_EISDIR: "EISDIR" };

/** The path a Node system error names, if it names one. */
function pathOf(error: object): string | undefined {
  const value: unknown = Reflect.get(error, "path");

  return typeof value === "string" ? value : undefined;
}

/**
 * Runs `work` and reports its failure as the contract's: a `ProviderError` passes through, a system error with a known code becomes one of that code under `syscall`, and anything else becomes `EIO`.
 */
export function guarded<T>(syscall: string, target: string | undefined, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (isProviderError(error)) throw error;
    const code: unknown =
      typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
    const path =
      target ?? (typeof error === "object" && error !== null ? pathOf(error) : undefined);
    const known = isErrorCode(code) ? code : typeof code === "string" ? ALIASES[code] : undefined;
    if (known !== undefined) {
      throw providerError(known, syscall, path === undefined ? {} : { path });
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new ProviderError({
      code: "EIO",
      syscall,
      ...(path === undefined ? {} : { path }),
      message: `EIO: ${detail}, ${syscall}`,
    });
  }
}
