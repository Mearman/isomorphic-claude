/**
 * Installs the JavaScript interpreter the `vm` shim makes its contexts in. It lives outside `src/shims`, so it is not part of the program's bundle: the host that runs the bundle (the page's process thread, a Node worker) loads it and installs it before the bundle, since loading it is asynchronous and the `vm` module's calls are not.
 */
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import type { QuickJSWASMModule } from "quickjs-emscripten-core";

/** The one load of the interpreter this realm makes. */
let loading: Promise<QuickJSWASMModule> | undefined;

/** Loads the interpreter, once per realm, and sets it where the `vm` shim reads it. */
export async function installVmInterpreter(): Promise<void> {
  loading ??= newQuickJSWASMModuleFromVariant(variant);
  const interpreter = await loading;
  globalThis.__VM_INTERPRETER = interpreter;
}
