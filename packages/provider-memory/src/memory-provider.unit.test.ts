import { runConformance } from "providers-contract/conformance.ts";
import { createMemoryProvider } from "./memory-provider.ts";

runConformance(
  "the memory provider",
  async () => {
    const provider = createMemoryProvider();
    provider.fs.mkdir({ path: "/conformance", recursive: true });

    return Promise.resolve({ provider: provider.async, root: "/conformance" });
  },
  { capabilities: ["fs", "process"] },
);
