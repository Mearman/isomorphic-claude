/**
 * Importing this module installs the shimmed `process`, timers, `global` and `Buffer` on the page, as the entry point needs before any other module runs. It is separate from `process.ts` so that importing the shim's `process` object (as `require("process")` does) has no effect on the page.
 */
import { installProcess } from "./process.ts";

installProcess(globalThis);
