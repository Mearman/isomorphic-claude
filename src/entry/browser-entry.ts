// Entry of the browser bundle. The shims that define globals (process and its timers, Buffer, the built-in module registry, Bun) are imported first, in order, and then the program runs. An esbuild `inject` list would add them to every module's initialisation and create import cycles, so the order is held here.
import "../shims/process-early.ts";
import "../shims/process-global.ts";
import "../shims/registry.ts";
import "../bun/bun-shim.ts";
import "/$bunfs/root/cli";
