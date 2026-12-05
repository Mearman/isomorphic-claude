/**
 * Feature probes and File System Access / OPFS host helpers exposed by `isobox` without pulling GPL runtimes into core bundles.
 */
import {
  pickLocalDirectory as pickFsaDirectory,
  supportsDirectoryPicker as supportsFsaDirectoryPicker,
  verifyPermission as verifyFsaPermission,
  type FsaDirectoryHandle,
  type FsaEnvironment,
  type FsaPermissionMode,
  type FsaPermissionState,
  type ShowDirectoryPickerOptions,
} from "provider-fsa/fsa-handles.ts";
import {
  restoreDirectoryMount as restoreFsaDirectoryMount,
  saveDirectoryHandle as saveFsaDirectoryHandle,
  type RestoredDirectoryMount,
  type StoredDirectoryRecord,
} from "provider-fsa/handle-store.ts";
import {
  supportsOpfs as supportsBrowserOpfs,
  type OpfsEnvironment,
} from "provider-opfs/opfs-backend.ts";

/**
 * Synchronous capability probe for WebAssembly JSPI (`WebAssembly.Suspending` and `WebAssembly.promising`) required by Tier 2 Unkernel.
 */
export function hasWebAssemblyJspi(): boolean {
  if (typeof WebAssembly !== "object" || typeof BigInt !== "function") return false;

  return (
    "Suspending" in WebAssembly &&
    typeof Reflect.get(WebAssembly, "Suspending") === "function" &&
    "promising" in WebAssembly &&
    typeof Reflect.get(WebAssembly, "promising") === "function"
  );
}

/** Whether Origin Private File System is available in the current environment. */
export async function supportsOpfs(environment?: Readonly<OpfsEnvironment>): Promise<boolean> {
  return supportsBrowserOpfs(environment);
}

/** Whether the browser offers `window.showDirectoryPicker` for local directory mounting. */
export function supportsDirectoryPicker(environment?: Readonly<FsaEnvironment>): boolean {
  return supportsFsaDirectoryPicker(environment);
}

/** Prompts the user to pick a local directory and returns its `FileSystemDirectoryHandle`. */
export async function pickLocalDirectory(
  options: Readonly<{
    pickerOptions?: Readonly<ShowDirectoryPickerOptions>;
    environment?: Readonly<FsaEnvironment>;
  }> &
    Readonly<ShowDirectoryPickerOptions> = {},
): Promise<FsaDirectoryHandle> {
  return pickFsaDirectory(options);
}

/** Options accepted by {@link restoreDirectoryMount}. */
export interface RestoreDirectoryMountOptions {
  readonly mode?: FsaPermissionMode;
  readonly request?: boolean;
  readonly environment?: FsaEnvironment;
}

/** Persists a granted `FileSystemDirectoryHandle` in IndexedDB under `id`. */
export async function saveDirectoryHandle(
  id: string,
  handle: Readonly<FsaDirectoryHandle>,
  options: Readonly<{ environment?: Readonly<FsaEnvironment> }> = {},
): Promise<StoredDirectoryRecord> {
  return saveFsaDirectoryHandle(id, handle, options.environment);
}

/** Restores a previously saved local directory mount handle and verifies permission. */
export async function restoreDirectoryMount(
  id: string,
  options: Readonly<RestoreDirectoryMountOptions> = {},
): Promise<RestoredDirectoryMount | undefined> {
  return restoreFsaDirectoryMount(id, options);
}

/** Queries (or requests when `request: true`) read or readwrite permission on a local directory handle. */
export async function verifyDirectoryPermission(
  handle: Readonly<FsaDirectoryHandle>,
  options: Readonly<{ mode?: FsaPermissionMode; request?: boolean }> = {},
): Promise<FsaPermissionState> {
  return verifyFsaPermission(handle, options);
}
