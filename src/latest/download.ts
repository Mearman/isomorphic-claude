/**
 * Downloads a platform package's tarball and returns the executable inside it, verifying the registry's integrity while the bytes stream.
 */
import { messageOf } from "./errors.ts";
import { verifyIntegrity } from "./integrity.ts";
import type { FetchLike, LatestRelease } from "./registry.ts";
import { readTarGz } from "./tarball.ts";
import type { TarEntryInfo, TarSelector } from "./tarball.ts";

/** Options of `downloadExecutable`. */
export interface DownloadOptions {
  /** The `fetch` to use. */
  readonly fetch: FetchLike;
  /** The release `fetchLatest` found. */
  readonly release: LatestRelease;
  /** Called with the compressed bytes read so far and the Content-Length when the response has one. */
  readonly onProgress?: (read: number, total: number | undefined) => void;
  /** Aborts the download. */
  readonly signal?: AbortSignal;
}

/** The tarball could not be downloaded: the request failed, the status was not 2xx or the response had no body. */
export class DownloadError extends Error {
  override name = "DownloadError";
}

const KIBIBYTE = 1024;

/** The smallest regular file taken for the executable when the platform package does not name it: documentation and manifests are far smaller, a Bun executable far larger. */
export const MIN_EXECUTABLE_BYTES = KIBIBYTE * KIBIBYTE;

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;

/** The executable's selector: its named path, else the first regular file big enough to be one. */
function selectorOf(release: LatestRelease): TarSelector {
  return release.executablePath ?? ((entry: TarEntryInfo) => entry.size >= MIN_EXECUTABLE_BYTES);
}

/**
 * Downloads the release's tarball as a stream and keeps only the executable.
 * @param options - The `fetch`, the release and a progress callback.
 * @returns The executable's bytes.
 * @throws `DownloadError`, `IntegrityMismatchError`, `UnsupportedIntegrityError`, `TarCorruptError` or `TarEntryNotFoundError`.
 */
export async function downloadExecutable(options: DownloadOptions): Promise<Uint8Array> {
  const { release } = options;
  let response: Response;
  try {
    response = await options.fetch(
      release.tarballUrl,
      options.signal === undefined ? undefined : { signal: options.signal },
    );
  } catch (error) {
    throw new DownloadError(`${release.tarballUrl} is unreachable: ${messageOf(error)}`, {
      cause: error,
    });
  }
  if (response.status < HTTP_OK_MIN || response.status > HTTP_OK_MAX) {
    throw new DownloadError(`${release.tarballUrl} answered ${String(response.status)}`);
  }
  if (response.body === null) {
    throw new DownloadError(`${release.tarballUrl} answered without a body`);
  }
  const body =
    release.integrity === undefined
      ? response.body
      : response.body.pipeThrough(verifyIntegrity(release.integrity));
  const length = Number.parseInt(response.headers.get("content-length") ?? "", 10);
  const entry = await readTarGz(body, selectorOf(release), {
    drain: release.integrity !== undefined,
    ...(Number.isInteger(length) ? { total: length } : {}),
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
  });

  return entry.bytes;
}
