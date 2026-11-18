import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeRegistry } from "./fake-registry.ts";
import type { FakeRegistry } from "./fake-registry.ts";
import { startRegistryMirror } from "./registry-mirror.ts";
import type { RegistryMirror } from "./registry-mirror.ts";

const PLATFORM_PACKAGE = "@anthropic-ai/claude-code-linux-x64";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

/** A fake registry, a cache directory and a mirror in front of them. */
async function start(): Promise<{ upstream: FakeRegistry; mirror: RegistryMirror; cache: string }> {
  const upstream = await startFakeRegistry({ version: "9.9.9", otherVersions: ["9.8.0"] });
  cleanups.push(upstream.close);
  const cache = mkdtempSync(path.join(tmpdir(), "mirror-"));
  cleanups.push(() => {
    rmSync(cache, { recursive: true, force: true });
  });
  const mirror = await startRegistryMirror({ upstream: upstream.url, cacheDir: cache });
  cleanups.push(mirror.close);

  return { upstream, mirror, cache };
}

describe("startRegistryMirror", () => {
  it("passes the launcher's packument through", async () => {
    const { mirror } = await start();
    const answer = await fetch(`${mirror.url}/@anthropic-ai/claude-code`);
    const document = (await answer.json()) as { versions: Record<string, unknown> };

    expect(Object.keys(document.versions).toSorted()).toEqual(["9.8.0", "9.9.9"]);
    expect(answer.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("points a manifest's tarball at itself", async () => {
    const { mirror } = await start();
    const manifest = (await (await fetch(`${mirror.url}/${PLATFORM_PACKAGE}/9.9.9`)).json()) as {
      dist: { tarball: string };
    };

    expect(manifest.dist.tarball.startsWith(`${mirror.url}/`)).toBe(true);
  });

  it("downloads a tarball once, keeps it in the cache directory and serves it from there after", async () => {
    const { upstream, mirror, cache } = await start();
    const manifest = (await (await fetch(`${mirror.url}/${PLATFORM_PACKAGE}/9.9.9`)).json()) as {
      dist: { tarball: string };
    };
    const first = new Uint8Array(await (await fetch(manifest.dist.tarball)).arrayBuffer());
    const second = new Uint8Array(await (await fetch(manifest.dist.tarball)).arrayBuffer());
    const fetched = upstream.requests.filter((request) => request.path.endsWith(".tgz"));

    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
    expect(fetched).toHaveLength(1);
    expect(readdirSync(cache)).toEqual(["claude-code-linux-x64-9.9.9.tgz"]);
  });

  it("keeps a version's tarball apart from another's", async () => {
    const { mirror, cache } = await start();
    await Promise.all(
      ["9.9.9", "9.8.0"].map(async (version) => {
        const manifest = (await (
          await fetch(`${mirror.url}/${PLATFORM_PACKAGE}/${version}`)
        ).json()) as {
          dist: { tarball: string };
        };
        await (await fetch(manifest.dist.tarball)).arrayBuffer();
      }),
    );

    expect(readdirSync(cache).toSorted()).toEqual([
      "claude-code-linux-x64-9.8.0.tgz",
      "claude-code-linux-x64-9.9.9.tgz",
    ]);
  });

  it("answers what upstream answered, such as a 404, and caches nothing for it", async () => {
    const { mirror, cache } = await start();
    const answer = await fetch(
      `${mirror.url}/${PLATFORM_PACKAGE}/-/claude-code-linux-x64-1.0.0.tgz`,
    );

    expect(answer.status).toBe(404);
    expect(readdirSync(cache)).toEqual([]);
  });

  it("refuses a tarball name that could leave the cache directory", async () => {
    const { mirror } = await start();
    const answer = await fetch(`${mirror.url}/${PLATFORM_PACKAGE}/-/..%2F..%2Fevil.tgz`);

    expect(answer.status).toBe(400);
  });
});
