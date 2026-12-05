/**
 * Public entry points for `isobox` unified tiered sandbox facade.
 */
export type {
  FsaDirectoryHandle,
  FsaEnvironment,
  FsaPermissionMode,
  FsaPermissionState,
  ShowDirectoryPickerOptions,
} from "provider-fsa/fsa-handles.ts";
export type { RestoredDirectoryMount, StoredDirectoryRecord } from "provider-fsa/handle-store.ts";
export type { OpfsEnvironment } from "provider-opfs/opfs-backend.ts";
export * from "./capabilities.ts";
export * from "./storage.ts";
export * from "./isobox.ts";
