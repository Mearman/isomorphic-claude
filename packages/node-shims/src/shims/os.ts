/**
 * Node's `os`: the facts of the host come from the provider the shims run against (`process.info`), so a remote provider reports the machine it serves and the in-memory one a fixed, plausible Linux host. `HOME` and `TMPDIR` of the process still win over the host's own, as in Node.
 */
import { hostInfo as host } from "./provider.ts";

const MS_PER_SECOND = 1000;
const MACHINES: Readonly<Record<string, string>> = { x64: "x86_64", arm64: "arm64", ia32: "i686" };
const TYPES: Readonly<Record<string, string>> = {
  linux: "Linux",
  darwin: "Darwin",
  win32: "Windows_NT",
};

/** The value of an environment variable of the process when it is set and not empty. */
function environment(name: string): string | undefined {
  const value = globalThis.process.env[name];

  return value === undefined || value === "" ? undefined : value;
}

export const platform = (): string => host().platform;
export const type = (): string => TYPES[host().platform] ?? host().platform;
export const arch = (): string => host().arch;
export const release = (): string => host().release;
export const version = (): string => `#1 ${host().platform}`;
export const machine = (): string => MACHINES[host().arch] ?? host().arch;

/** The `HOME` of the process, or the host's home directory when it is unset or empty. */
export const homedir = (): string => environment("HOME") ?? host().homedir;

/** The temporary directory: `TMPDIR`, `TMP` or `TEMP` of the process, else the host's own. */
export const tmpdir = (): string =>
  (environment("TMPDIR") ?? environment("TMP") ?? environment("TEMP") ?? host().tmpdir).replace(
    /(?<=.)\/$/,
    "",
  );
export const hostname = (): string => host().hostname;

/** The user of the host. */
export const userInfo = (): {
  username: string;
  uid: number;
  gid: number;
  shell: string;
  homedir: string;
} => ({
  username: host().username,
  uid: host().uid,
  gid: host().gid,
  shell: host().shell,
  homedir: homedir(),
});

/** One idle placeholder processor per core of the host. */
export const cpus = (): {
  model: string;
  speed: number;
  times: { user: number; nice: number; sys: number; idle: number; irq: number };
}[] =>
  Array.from({ length: host().cpuCount }, () => ({
    model: host().arch,
    speed: 0,
    times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
  }));

export const availableParallelism = (): number => host().cpuCount;
export const totalmem = (): number => host().totalMemory;
export const freemem = (): number => host().freeMemory;
export const uptime = (): number => performance.now() / MS_PER_SECOND;
export const loadavg = (): [number, number, number] => [0, 0, 0];
export const getPriority = (): number => 0;
export const setPriority = (): void => undefined;
export const networkInterfaces = (): Record<string, never> => ({});
export const endianness = (): "LE" => "LE";
export const EOL = "\n";
export const devNull = "/dev/null";
export const constants = { signals: {}, errno: {} };

export default {
  getPriority,
  setPriority,
  platform,
  type,
  arch,
  release,
  version,
  machine,
  homedir,
  tmpdir,
  hostname,
  userInfo,
  cpus,
  availableParallelism,
  totalmem,
  freemem,
  uptime,
  loadavg,
  networkInterfaces,
  endianness,
  EOL,
  devNull,
  constants,
};
