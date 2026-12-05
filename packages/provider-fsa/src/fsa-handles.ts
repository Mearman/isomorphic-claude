/**
 * File System Access API (`FileSystemDirectoryHandle`, `showDirectoryPicker`) structural wrappers, feature detection, and read/write permission checks.
 */
import { providerError } from "providers-contract/errors.ts";

/** Access mode requested from a browser directory handle. */
export type FsaPermissionMode = "read" | "readwrite";

/** Permission state returned by `queryPermission` or `requestPermission`. */
export type FsaPermissionState = "granted" | "denied" | "prompt";

/** Write payload accepted by `FileSystemWritableFileStream.write`. */
export type FsaWriteChunk =
  | Uint8Array<ArrayBuffer>
  | Readonly<{ type: "write"; position?: number; data: Uint8Array<ArrayBuffer> }>;

/** Minimal `FileSystemWritableFileStream` subset used by `provider-fsa`. */
export interface FsaWritableStream {
  readonly write: (data: FsaWriteChunk) => Promise<void>;
  readonly truncate?: (size: number) => Promise<void>;
  readonly close: () => Promise<void>;
}

/** Minimal `FileSystemFileHandle` subset matching browser handles and test mocks. */
export interface FsaFileHandle {
  readonly kind: "file";
  readonly name: string;
  readonly getFile: () => Promise<Blob>;
  readonly createWritable: (
    options?: Readonly<{ keepExistingData?: boolean }>,
  ) => Promise<FsaWritableStream>;
  readonly queryPermission?: (
    options?: Readonly<{ mode?: FsaPermissionMode }>,
  ) => Promise<FsaPermissionState>;
  readonly requestPermission?: (
    options?: Readonly<{ mode?: FsaPermissionMode }>,
  ) => Promise<FsaPermissionState>;
  readonly move?: (destinationDirectory: FsaDirectoryHandle, newName?: string) => Promise<void>;
}

/** Minimal `FileSystemDirectoryHandle` subset matching Chromium handles and test mocks. */
export interface FsaDirectoryHandle {
  readonly kind: "directory";
  readonly name: string;
  readonly getDirectoryHandle: (
    name: string,
    options?: Readonly<{ create?: boolean }>,
  ) => Promise<FsaDirectoryHandle>;
  readonly getFileHandle: (
    name: string,
    options?: Readonly<{ create?: boolean }>,
  ) => Promise<FsaFileHandle>;
  readonly removeEntry: (
    name: string,
    options?: Readonly<{ recursive?: boolean }>,
  ) => Promise<void>;
  readonly entries: () => AsyncIterable<readonly [string, FsaFileHandle | FsaDirectoryHandle]>;
  readonly queryPermission?: (
    options?: Readonly<{ mode?: FsaPermissionMode }>,
  ) => Promise<FsaPermissionState>;
  readonly requestPermission?: (
    options?: Readonly<{ mode?: FsaPermissionMode }>,
  ) => Promise<FsaPermissionState>;
  readonly move?: (destinationDirectory: FsaDirectoryHandle, newName?: string) => Promise<void>;
}

/** Options accepted by `window.showDirectoryPicker`. */
export interface ShowDirectoryPickerOptions {
  readonly id?: string;
  readonly mode?: FsaPermissionMode;
}

/** Codec used only when a test IndexedDB polyfill cannot structured-clone host platform handles. */
export interface FsaHandleCodec {
  readonly encode: (handle: Readonly<FsaDirectoryHandle>) => unknown;
  readonly decode: (stored: unknown) => unknown;
}

/** Browser globals injected by tests so capability detection and IDB handle storage work without mutating globals. */
export interface FsaEnvironment {
  readonly showDirectoryPicker?: (
    options?: Readonly<ShowDirectoryPickerOptions>,
  ) => Promise<FsaDirectoryHandle>;
  readonly indexedDB?: IDBFactory;
  readonly handleCodec?: FsaHandleCodec;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Runtime type check verifying an arbitrary structured-cloned IDB value looks like a `FileSystemDirectoryHandle`. */
export function isFsaDirectoryHandle(value: unknown): value is FsaDirectoryHandle {
  return (
    isRecord(value) &&
    value["kind"] === "directory" &&
    typeof value["name"] === "string" &&
    typeof value["getDirectoryHandle"] === "function" &&
    typeof value["getFileHandle"] === "function" &&
    typeof value["removeEntry"] === "function" &&
    typeof value["entries"] === "function"
  );
}

/** Name of a DOMException / Error when available. */
export function errorNameOf(error: unknown): string | undefined {
  return isRecord(error) && typeof error["name"] === "string" ? error["name"] : undefined;
}

/** Whether `error` indicates a missing file or directory in Web File System APIs. */
export function isNotFoundError(error: unknown): boolean {
  return errorNameOf(error) === "NotFoundError";
}

/** Whether `error` indicates a refused browser file permission. */
export function isPermissionError(error: unknown): boolean {
  const name = errorNameOf(error);

  return name === "NotAllowedError" || name === "SecurityError";
}

/** Copies `data` into a standalone `ArrayBuffer`-backed `Uint8Array`. */
export function ownedBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);

  return copy;
}

/** Modified timestamp in ms of a Web `Blob` / `File`, or `undefined` when the blob omits `lastModified`. */
export function blobLastModified(blob: Readonly<Blob>): number | undefined {
  const value: unknown = Reflect.get(blob, "lastModified");

  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function defaultPicker():
  ((options?: Readonly<ShowDirectoryPickerOptions>) => Promise<FsaDirectoryHandle>) | undefined {
  const fn: unknown = Reflect.get(globalThis, "showDirectoryPicker");
  if (typeof fn !== "function") return undefined;

  return async (options) => {
    const result: unknown = await Reflect.apply(
      fn,
      globalThis,
      options === undefined ? [] : [options],
    );
    if (!isFsaDirectoryHandle(result)) {
      throw providerError("EIO", "showDirectoryPicker");
    }

    return result;
  };
}

/** Whether `window.showDirectoryPicker` is supported in the current browser context (true in Chromium desktop, false in Firefox and Safari). */
export function supportsDirectoryPicker(environment?: Readonly<FsaEnvironment>): boolean {
  if (environment?.showDirectoryPicker !== undefined) return true;

  return typeof Reflect.get(globalThis, "showDirectoryPicker") === "function";
}

/** Opens the browser's directory picker for `options.mode` (default `"readwrite"`). */
export async function pickLocalDirectory(
  options: Readonly<ShowDirectoryPickerOptions & { environment?: FsaEnvironment }> = {},
): Promise<FsaDirectoryHandle> {
  const { environment, ...pickerOptions } = options;
  const picker = environment?.showDirectoryPicker ?? defaultPicker();
  if (picker === undefined) {
    throw providerError("ENOSYS", "showDirectoryPicker");
  }

  return picker({ ...pickerOptions, mode: pickerOptions.mode ?? "readwrite" });
}

/** Checks and optionally prompts for `mode` permission on `handle`. */
export async function verifyPermission(
  handle: Readonly<FsaDirectoryHandle>,
  options: Readonly<{ mode?: FsaPermissionMode; request?: boolean }> = {},
): Promise<FsaPermissionState> {
  const mode = options.mode ?? "readwrite";
  if (typeof handle.queryPermission === "function") {
    const current = await handle.queryPermission({ mode });
    if (current === "granted") return "granted";
  } else if (options.request !== true) {
    return "granted";
  }

  if (options.request === true && typeof handle.requestPermission === "function") {
    return handle.requestPermission({ mode });
  }

  return typeof handle.queryPermission === "function"
    ? handle.queryPermission({ mode })
    : "granted";
}
