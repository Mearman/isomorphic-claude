/**
 * Node's `os` for the browser: a fixed, plausible Linux host.
 */

/** The core count reported when the browser does not say. */
const DEFAULT_CORES = 2;
const FIXED_UID = 1000;
const TOTAL_MEMORY = 8e9;
const FREE_MEMORY = 4e9;
const MS_PER_SECOND = 1000;

/** The cores of the browser, or two when it does not say. */
const cores = (): number => {
  const count = navigator.hardwareConcurrency;

  return count > 0 ? count : DEFAULT_CORES;
};

export const platform = (): string => "linux";
export const type = (): string => "Linux";
export const arch = (): string => "x64";
export const release = (): string => "6.1.0";
export const version = (): string => "#1 SMP";
export const machine = (): string => "x86_64";

/** The `HOME` of the process, or a fixed directory when it is unset or empty. */
export const homedir = (): string => {
  const home = globalThis.process.env["HOME"];

  return home === undefined || home === "" ? "/home/user" : home;
};

export const tmpdir = (): string => "/tmp";
export const hostname = (): string => "browser";

/** The fixed user of the fixed host. */
export const userInfo = (): {
  username: string;
  uid: number;
  gid: number;
  shell: string;
  homedir: string;
} => ({
  username: "user",
  uid: FIXED_UID,
  gid: FIXED_UID,
  shell: "/bin/bash",
  homedir: homedir(),
});

/** One idle placeholder processor per core of the browser. */
export const cpus = (): {
  model: string;
  speed: number;
  times: { user: number; nice: number; sys: number; idle: number; irq: number };
}[] =>
  Array.from({ length: cores() }, () => ({
    model: "browser",
    speed: 0,
    times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
  }));

export const availableParallelism = (): number => cores();
export const totalmem = (): number => TOTAL_MEMORY;
export const freemem = (): number => FREE_MEMORY;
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
