import { describe, expect, it } from "vitest";
import { runConformance } from "providers-contract/conformance.ts";
import { createMemoryProvider } from "./memory-provider.ts";
import { SHIM_MARKER } from "./shim-program.ts";

const PERMISSION_BITS = 0o777;

describe("the memory provider's seed", () => {
  it("makes a file holding the shim marker an executable and leaves any other file as written", () => {
    const provider = createMemoryProvider({
      files: { "/usr/bin/rg": SHIM_MARKER, "/work/a.txt": "text" },
    });
    const mode = (path: string): number =>
      provider.fs.stat({ path, follow: true }).mode & PERMISSION_BITS;

    expect([mode("/usr/bin/rg"), mode("/work/a.txt")]).toEqual([0o755, 0o644]);
  });
});

runConformance("the memory provider", async () => {
  const provider = createMemoryProvider();
  provider.fs.mkdir({ path: "/conformance", recursive: true });

  return Promise.resolve({ provider: provider.async, root: "/conformance" });
});
