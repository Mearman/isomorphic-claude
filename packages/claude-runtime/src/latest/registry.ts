/**
 * Reads the npm registry for the newest Claude Code and the platform package that holds its executable. The main package is only a launcher: its `optionalDependencies` name one package per platform, and the program is the native Bun executable inside that package's tarball.
 */
import { z } from "zod";
import { messageOf } from "./errors.ts";

/** The platform packages the page can run the code of: the executable is only read for its embedded JavaScript, so the platform need not match the machine. */
export const PLATFORMS = ["darwin-arm64", "linux-x64", "linux-x64-musl", "linux-arm64"] as const;

/** A platform package suffix. */
export type PlatformOption = (typeof PLATFORMS)[number];

/** The platform read when the caller names none: its executable is the one most hosts can fetch and the layout `extractBunModules` reads. */
export const DEFAULT_PLATFORM: PlatformOption = "linux-x64";

/** The dist-tag that names the newest release, which is the version loaded until another is chosen. */
export const DEFAULT_VERSION_TAG = "latest";

/** The public npm registry. */
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

/** The launcher package. */
export const MAIN_PACKAGE = "@anthropic-ai/claude-code";

/** The `fetch` the page or a test supplies. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Options of `fetchRelease`. */
export interface FetchReleaseOptions {
  /** The `fetch` to use. */
  readonly fetch: FetchLike;
  /** The registry's base URL, without a trailing slash; defaults to the public registry. */
  readonly registry?: string;
  /** The platform package to read; defaults to `DEFAULT_PLATFORM`. */
  readonly platform?: PlatformOption;
  /** The version to find, or a dist-tag naming one; defaults to `DEFAULT_VERSION_TAG`. */
  readonly version?: string;
  /** Aborts the requests. */
  readonly signal?: AbortSignal;
}

/** What `fetchRelease` found. */
export interface Release {
  /** The version found. */
  readonly version: string;
  /** The platform package's name, such as `@anthropic-ai/claude-code-linux-x64`. */
  readonly platformPackage: string;
  /** Where the platform package's tarball is. */
  readonly tarballUrl: string;
  /** The tarball's `sha512-` integrity string, when the registry gives one. */
  readonly integrity?: string;
  /** The executable's path inside the tarball, when the platform package's `bin` names one. */
  readonly executablePath?: string;
}

/** Why the packument could not be read: the registry did not answer, or answered with a status outside 2xx. */
export class PackumentUnreachableError extends Error {
  override name = "PackumentUnreachableError";

  /** The HTTP status when the registry answered, undefined when it did not. */
  readonly status: number | undefined;

  /**
   * @param message - What was requested and how it failed.
   * @param options - The underlying error as `cause`, and the HTTP status when there was an answer.
   */
  constructor(message: string, options: ErrorOptions & { status?: number } = {}) {
    super(message, options);
    this.status = options.status;
  }
}

/** The registry answered but not with the document the code expects. */
export class PackumentMalformedError extends Error {
  override name = "PackumentMalformedError";
}

/** The registry publishes no such version or dist-tag. */
export class UnknownVersionError extends Error {
  override name = "UnknownVersionError";
}

/** The release has no package for the requested platform, or the registry has no such package. */
export class NoPlatformPackageError extends Error {
  override name = "NoPlatformPackageError";
}

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_NOT_FOUND = 404;
const NPM_PREFIX = "package/";

const MainPackument = z.object({
  "dist-tags": z.record(z.string(), z.string()),
  versions: z.record(
    z.string(),
    z.object({ optionalDependencies: z.record(z.string(), z.string()).optional() }),
  ),
});

const PlatformManifest = z.object({
  version: z.string().min(1),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  dist: z.object({
    tarball: z.url(),
    integrity: z.string().min(1).optional(),
  }),
});

/** Fetches a JSON document, naming the URL and the way it failed. */
async function getJson(options: FetchReleaseOptions, url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await options.fetch(
      url,
      options.signal === undefined ? undefined : { signal: options.signal },
    );
  } catch (error) {
    throw new PackumentUnreachableError(`${url} is unreachable: ${messageOf(error)}`, {
      cause: error,
    });
  }
  if (response.status < HTTP_OK_MIN || response.status > HTTP_OK_MAX) {
    throw new PackumentUnreachableError(`${url} answered ${String(response.status)}`, {
      status: response.status,
    });
  }
  try {
    return await response.json();
  } catch (error) {
    throw new PackumentMalformedError(`${url} did not answer with JSON: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

/** Reads and checks the launcher's packument. */
async function readMain(
  options: FetchReleaseOptions,
  mainUrl: string,
): Promise<z.output<typeof MainPackument>> {
  return parseDocument(MainPackument, await getJson(options, mainUrl), mainUrl);
}

/** Parses a document with a schema, naming the URL and the first issue. */
function parseDocument<Schema extends z.ZodType>(
  schema: Schema,
  document: unknown,
  url: string,
): z.output<Schema> {
  const parsed = schema.safeParse(document);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined ? "" : ` (${issue.path.join(".")}: ${issue.message})`;
    throw new PackumentMalformedError(`${url} is not the expected document${where}`);
  }

  return parsed.data;
}

/** The executable's path in the tarball from a manifest's `bin`: the entry named `claude`, else the only entry. */
function executableOf(bin: z.output<typeof PlatformManifest>["bin"]): string | undefined {
  if (bin === undefined) {
    return undefined;
  }
  const relative = typeof bin === "string" ? bin : (bin["claude"] ?? Object.values(bin)[0]);

  return relative === undefined ? undefined : `${NPM_PREFIX}${relative.replace(/^\.?\//, "")}`;
}

/**
 * Finds the newest Claude Code and where the executable of one platform can be downloaded.
 * @param options - The `fetch`, the registry and the platform.
 * @returns The version, the platform package, its tarball URL and, when the registry gives them, its integrity and executable path.
 * @throws `PackumentUnreachableError` when a request fails or is not 2xx, `PackumentMalformedError` when a document is not what is expected, `UnknownVersionError` when there is no `latest` tag, `NoPlatformPackageError` when the release has no package for the platform.
 */
export async function fetchRelease(options: FetchReleaseOptions): Promise<Release> {
  const registry = options.registry ?? DEFAULT_REGISTRY;
  const platform = options.platform ?? DEFAULT_PLATFORM;
  const wanted = options.version ?? DEFAULT_VERSION_TAG;
  const mainUrl = `${registry}/${MAIN_PACKAGE}`;
  const main = await readMain(options, mainUrl);
  const version = main["dist-tags"][wanted] ?? wanted;
  const release = main.versions[version];
  if (release === undefined) {
    throw new UnknownVersionError(`${mainUrl} publishes no version or dist-tag "${wanted}"`);
  }
  const platformPackage = `${MAIN_PACKAGE}-${platform}`;
  if (release.optionalDependencies?.[platformPackage] === undefined) {
    throw new NoPlatformPackageError(`${version} has no package for ${platform}`);
  }
  const manifestUrl = `${registry}/${platformPackage}/${version}`;
  let document: unknown;
  try {
    document = await getJson(options, manifestUrl);
  } catch (error) {
    if (error instanceof PackumentUnreachableError && error.status === HTTP_NOT_FOUND) {
      throw new NoPlatformPackageError(`${platformPackage} ${version} is not in the registry`, {
        cause: error,
      });
    }
    throw error;
  }
  const manifest = parseDocument(PlatformManifest, document, manifestUrl);
  const executablePath = executableOf(manifest.bin);

  return {
    version,
    platformPackage,
    tarballUrl: manifest.dist.tarball,
    ...(manifest.dist.integrity === undefined ? {} : { integrity: manifest.dist.integrity }),
    ...(executablePath === undefined ? {} : { executablePath }),
  };
}

/** One published release that has a package for the platform. */
export interface ListedRelease {
  /** The version. */
  readonly version: string;
  /** The dist-tags that name it, such as `latest`. */
  readonly tags: readonly string[];
}

/**
 * Lists the releases that carry a package for one platform.
 * @param options - The `fetch`, the registry and the platform; `version` is ignored.
 * @returns The releases, newest first by version number, each with the dist-tags that name it.
 * @throws `PackumentUnreachableError` when the request fails or is not 2xx, and `PackumentMalformedError` when the document is not what is expected.
 */
export async function listReleases(options: FetchReleaseOptions): Promise<ListedRelease[]> {
  const registry = options.registry ?? DEFAULT_REGISTRY;
  const platformPackage = `${MAIN_PACKAGE}-${options.platform ?? DEFAULT_PLATFORM}`;
  const main = await readMain(options, `${registry}/${MAIN_PACKAGE}`);

  return Object.entries(main.versions)
    .filter(([, release]) => release.optionalDependencies?.[platformPackage] !== undefined)
    .map(([version]) => ({
      version,
      tags: Object.entries(main["dist-tags"]).flatMap(([tag, tagged]) =>
        tagged === version ? [tag] : [],
      ),
    }))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
}
