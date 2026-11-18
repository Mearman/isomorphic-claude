import { createHash } from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { buildSyntheticBinary } from "../build/synthetic-binary.ts";
import type { SyntheticLayout, SyntheticModule } from "../build/synthetic-binary.ts";
import { MAIN_PACKAGE } from "../latest/registry.ts";
import type { PlatformOption } from "../latest/registry.ts";
import { buildTarGz } from "./tar-builder.ts";

/** What the fake registry gets wrong, one at a time. */
export type RegistryFault =
  | "none"
  /** The main packument answers 404. */
  | "packument-404"
  /** The main packument is JSON of the wrong shape. */
  | "packument-malformed"
  /** The main packument has no `latest` dist-tag. */
  | "no-latest-tag"
  /** The release lists no package for the requested platform. */
  | "no-platform-package"
  /** The tarball is cut off part-way. */
  | "tarball-truncated"
  /** The tarball's bytes are damaged in the middle. */
  | "tarball-corrupt"
  /** The published integrity is of other bytes. */
  | "wrong-integrity"
  /** The executable is not a Bun executable any reader recognises. */
  | "unrecognised-layout"
  /** The executable bundles fine and throws when it boots. */
  | "bundle-fails-to-boot";

/** Options of `startFakeRegistry`. */
export interface FakeRegistryOptions {
  /** What to get wrong; defaults to nothing. */
  readonly fault?: RegistryFault;
  /** The version published as `latest`; defaults to `9.9.9`. */
  readonly version?: string;
  /** Further versions published beside `latest`, each with a tarball of its own. Defaults to none. */
  readonly otherVersions?: readonly string[];
  /** The modules of the executable of each further version; defaults to the small program that declares that version. */
  readonly otherModules?: (version: string) => readonly SyntheticModule[];
  /** The platform package published; defaults to `linux-x64`. */
  readonly platform?: PlatformOption;
  /** The synthetic executable's layout; defaults to `elf-appended`. */
  readonly layout?: SyntheticLayout;
  /** The modules of the synthetic executable; defaults to a small program that prints its version for `--version`. */
  readonly modules?: readonly SyntheticModule[];
  /** Leave `bin` out of the platform manifest, as the real registry does, so the executable is found by size. */
  readonly omitBin?: boolean;
  /** Bytes of a text asset embedded in the default executable, to make it larger than the size the downloader takes for an executable when `omitBin` is set. Defaults to none. */
  readonly executablePaddingBytes?: number;
  /** The loopback port; 0 picks a free one. */
  readonly port?: number;
}

/** A request the fake registry served, for a test to assert on. */
export interface RegistryRequest {
  readonly method: string;
  readonly path: string;
}

/** A running fake registry. */
export interface FakeRegistry {
  /** The base URL to pass as `registry`. */
  readonly url: string;
  /** The version published as `latest`. */
  readonly version: string;
  /** Every request served so far, in order. */
  readonly requests: readonly RegistryRequest[];
  /** The tarball's `sha512-` integrity as the packument publishes it. */
  readonly integrity: string;
  /** The size of the executable the tarball carries. */
  readonly executableBytes: number;
  /** Stops the server. */
  readonly close: () => Promise<void>;
}

const LOOPBACK = "127.0.0.1";
const OK = 200;
const NOT_FOUND = 404;
const NO_CONTENT = 204;
const TRUNCATED_FRACTION = 0.6;
const CORRUPT_FROM_FRACTION = 0.3;
const CORRUPT_BYTES = 64;
const DEFAULT_VERSION = "9.9.9";
const EXECUTABLE_NAME = "claude";
const TEXT_LOADER = 13;
const BYTE_MASK = 0xff;

/** The default synthetic program: declares its version and prints it for `--version`. */
function defaultModules(version: string, boots: boolean): readonly SyntheticModule[] {
  const body = boots
    ? 'throw new Error("synthetic boot failure");'
    : `if (globalThis.process?.argv?.includes("--version")) { globalThis.process.stdout.write("${version} (Claude Code)\\n"); }`;

  return [
    {
      name: "/$bunfs/root/cli",
      contents: `const build = { VERSION:"${version}" };\n${body}\nexport default build;\n`,
    },
  ];
}

/** The `sha512-` integrity string of some bytes. */
function integrityOf(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** The registry's CORS headers: it answers any origin. */
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "*",
};

/** Sends a JSON document. */
function sendJson(response: ServerResponse, status: number, document: unknown): void {
  response.writeHead(status, { ...CORS, "content-type": "application/json" });
  response.end(JSON.stringify(document));
}

/**
 * Starts a fake npm registry on a loopback port, serving the launcher's packument, a platform package's manifest and a tarball built in memory around a synthetic executable, with a switch to make each stage fail.
 * @param options - The fault, the version, the platform and the executable's shape.
 * @returns The running registry.
 */
export async function startFakeRegistry(options: FakeRegistryOptions = {}): Promise<FakeRegistry> {
  const fault = options.fault ?? "none";
  const version = options.version ?? DEFAULT_VERSION;
  const platform = options.platform ?? "linux-x64";
  const platformPackage = `${MAIN_PACKAGE}-${platform}`;
  const executable =
    fault === "unrecognised-layout"
      ? new TextEncoder().encode("this is not an executable of any known layout")
      : buildSyntheticBinary({
          layout: options.layout ?? "elf-appended",
          modules: options.modules ?? [
            ...defaultModules(version, fault === "bundle-fails-to-boot"),
            ...(options.executablePaddingBytes === undefined
              ? []
              : [
                  {
                    name: "/$bunfs/root/padding.txt",
                    contents: "x".repeat(options.executablePaddingBytes),
                    loader: TEXT_LOADER,
                  },
                ]),
          ],
        });

  const tarball = buildTarGz([
    { path: "package/LICENSE.md", contents: "synthetic licence\n" },
    { path: `package/${EXECUTABLE_NAME}`, contents: executable },
    { path: "package/package.json", contents: JSON.stringify({ name: platformPackage, version }) },
  ]);
  let served = tarball;
  if (fault === "tarball-truncated") {
    served = tarball.subarray(0, Math.floor(tarball.length * TRUNCATED_FRACTION));
  } else if (fault === "tarball-corrupt") {
    served = Uint8Array.from(tarball);
    const from = Math.floor(served.length * CORRUPT_FROM_FRACTION);
    for (let at = from; at < from + CORRUPT_BYTES && at < served.length; at += 1) {
      served[at] = (served[at] ?? 0) ^ BYTE_MASK;
    }
  }
  const integrity =
    fault === "wrong-integrity"
      ? integrityOf(new TextEncoder().encode("other"))
      : integrityOf(tarball);
  const requests: RegistryRequest[] = [];
  const others = new Map(
    (options.otherVersions ?? []).map((other) => {
      const bytes = buildSyntheticBinary({
        layout: options.layout ?? "elf-appended",
        modules: options.otherModules?.(other) ?? defaultModules(other, false),
      });
      const archive = buildTarGz([
        { path: `package/${EXECUTABLE_NAME}`, contents: bytes },
        {
          path: "package/package.json",
          contents: JSON.stringify({ name: platformPackage, version: other }),
        },
      ]);

      return [other, { archive, integrity: integrityOf(archive) }] as const;
    }),
  );
  const tarballPathOf = (of: string): string =>
    `/${platformPackage}/-/${platformPackage.split("/")[1] ?? ""}-${of}.tgz`;
  const tarballPath = tarballPathOf(version);
  let baseUrl = "";

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const path = decodeURIComponent(request.url ?? "/");
    requests.push({ method: request.method ?? "GET", path });
    if (request.method === "OPTIONS") {
      response.writeHead(NO_CONTENT, CORS);
      response.end();

      return;
    }
    if (path === `/${MAIN_PACKAGE}`) {
      if (fault === "packument-404") {
        sendJson(response, NOT_FOUND, { error: "Not found" });
      } else if (fault === "packument-malformed") {
        sendJson(response, OK, { name: MAIN_PACKAGE, "dist-tags": "latest" });
      } else {
        sendJson(response, OK, {
          name: MAIN_PACKAGE,
          "dist-tags": fault === "no-latest-tag" ? {} : { latest: version },
          versions: Object.fromEntries(
            [version, ...others.keys()].map((published) => [
              published,
              {
                version: published,
                bin: { claude: "bin/claude.exe" },
                optionalDependencies:
                  fault === "no-platform-package" ? {} : { [platformPackage]: published },
              },
            ]),
          ),
        });
      }

      return;
    }
    if (path === `/${platformPackage}/${version}`) {
      sendJson(response, OK, {
        name: platformPackage,
        version,
        ...(options.omitBin === true ? {} : { bin: { claude: EXECUTABLE_NAME } }),
        dist: { tarball: `${baseUrl}${tarballPath}`, integrity },
      });

      return;
    }
    for (const [other, built] of others) {
      if (path === `/${platformPackage}/${other}`) {
        sendJson(response, OK, {
          name: platformPackage,
          version: other,
          ...(options.omitBin === true ? {} : { bin: { claude: EXECUTABLE_NAME } }),
          dist: { tarball: `${baseUrl}${tarballPathOf(other)}`, integrity: built.integrity },
        });

        return;
      }
      if (path === tarballPathOf(other)) {
        response.writeHead(OK, {
          ...CORS,
          "content-type": "application/octet-stream",
          "content-length": String(built.archive.length),
        });
        response.end(built.archive);

        return;
      }
    }
    if (path === tarballPath) {
      response.writeHead(OK, {
        ...CORS,
        "content-type": "application/octet-stream",
        "content-length": String(served.length),
      });
      response.end(served);

      return;
    }
    sendJson(response, NOT_FOUND, { error: "Not found" });
  };

  const server = http.createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, LOOPBACK, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the fake registry has no port");
  }
  baseUrl = `http://${LOOPBACK}:${String(address.port)}`;

  return {
    url: baseUrl,
    version,
    requests,
    integrity,
    executableBytes: executable.length,
    close: async () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) {
            resolve();
          } else {
            reject(error);
          }
        });
        server.closeAllConnections();
      }),
  };
}
