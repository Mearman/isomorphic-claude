/**
 * Tiered browser storage composition across in-memory (`provider-memory`), multi-tab IndexedDB (`provider-idb`), Origin Private File System (`provider-opfs`), and mounted local directories (`provider-fsa`).
 */
import { createFsaProvider } from "provider-fsa/session.ts";
import type { FsaDirectoryHandle, FsaEnvironment } from "provider-fsa/fsa-handles.ts";
import { createMountedFileSystem, type MountedFileSystem } from "provider-fsa/mount.ts";
import { openStoredDirectorySession, type FsaHostOverrides } from "provider-fsa/session.ts";
import {
  openSession as openIdbSession,
  type IdbEnvironment,
  type OpenOptions as IdbOpenOptions,
} from "provider-idb/session.ts";
import {
  createMemoryProvider,
  type MemoryProviderOptions,
} from "provider-memory/memory-provider.ts";
import { openSession as openOpfsSession, type OpfsHostOverrides } from "provider-opfs/session.ts";
import type { OpfsAccessPreference, OpfsEnvironment } from "provider-opfs/opfs-backend.ts";
import type {
  AsyncCapability,
  AsyncProvider,
  SyncCapability,
} from "providers-contract/provider.ts";
import { resolveFrom } from "providers-contract/paths.ts";

/** Supported local/browser storage tiers backing an `isobox` instance. */
export type IsoboxStorageKind = "memory" | "idb" | "opfs" | "fsa";

/** In-memory transient storage configuration (`provider-memory`). */
export interface IsoboxMemoryStorageOptions extends MemoryProviderOptions {
  readonly kind: "memory";
  readonly id?: string;
}

/** Multi-tab IndexedDB session storage configuration (`provider-idb`). */
export interface IsoboxIdbStorageOptions {
  readonly kind: "idb";
  readonly sessionId: string;
  readonly host?: IdbOpenOptions["host"];
  readonly environment?: IdbEnvironment;
}

/** Origin Private File System session storage configuration (`provider-opfs`). */
export interface IsoboxOpfsStorageOptions {
  readonly kind: "opfs";
  readonly sessionId: string;
  readonly host?: OpfsHostOverrides;
  readonly environment?: OpfsEnvironment;
  readonly preference?: OpfsAccessPreference;
}

/** Local directory handle (`provider-fsa`), either direct or previously saved under IndexedDB and optionally mounted into an `idb`/`opfs`/`memory` base store. */
export interface IsoboxFsaStorageOptions {
  readonly kind: "fsa";
  readonly sessionId: string;
  readonly handle?: FsaDirectoryHandle;
  readonly localId?: string;
  readonly stored?: boolean;
  readonly requestPermission?: boolean;
  readonly skipPermissionCheck?: boolean;
  readonly mountPath?: string;
  readonly baseStorage?: "idb" | "opfs" | "memory";
  readonly host?: FsaHostOverrides;
  readonly environment?: FsaEnvironment;
  readonly idbEnvironment?: IdbEnvironment;
  readonly opfsEnvironment?: OpfsEnvironment;
  readonly opfsPreference?: OpfsAccessPreference;
}

/** Declarative storage specification accepted by `createIsobox`. */
export type IsoboxStorageSpec =
  | IsoboxMemoryStorageOptions
  | IsoboxIdbStorageOptions
  | IsoboxOpfsStorageOptions
  | IsoboxFsaStorageOptions;

/** Change-notifying contract filesystem returned by all `isobox` storage and execution tiers. */
export interface IsoboxFileSystem extends AsyncCapability<"fs"> {
  readonly onChange: NonNullable<MountedFileSystem["onChange"]>;
}

/** Opened storage bundle returned by {@link openIsoboxStorage}. */
export interface OpenedIsoboxStorage {
  readonly storageKind: IsoboxStorageKind;
  readonly id: string;
  readonly fs: IsoboxFileSystem;
  readonly provider: AsyncProvider;
  readonly syncFs?: SyncCapability<"fs">;
  readonly syncExec?: SyncCapability<"exec">;
  readonly close: () => void;
}

function attachNoopOnChange(fs: Readonly<AsyncCapability<"fs">>): IsoboxFileSystem {
  return {
    ...fs,
    onChange: () => () => undefined,
  };
}

async function openBaseOverlayStore(
  kind: "idb" | "opfs" | "memory",
  options: Readonly<IsoboxFsaStorageOptions>,
): Promise<OpenedIsoboxStorage> {
  if (kind === "opfs") {
    return openIsoboxStorage({
      kind: "opfs",
      sessionId: options.sessionId,
      ...(options.host === undefined ? {} : { host: options.host }),
      ...(options.opfsEnvironment === undefined ? {} : { environment: options.opfsEnvironment }),
      ...(options.opfsPreference === undefined ? {} : { preference: options.opfsPreference }),
    });
  }
  if (kind === "memory") {
    return openIsoboxStorage({
      kind: "memory",
      id: options.sessionId,
      ...(options.host?.cwd === undefined ? {} : { cwd: options.host.cwd }),
      ...(options.host?.env === undefined ? {} : { env: options.host.env }),
      ...(options.host?.homedir === undefined ? {} : { homedir: options.host.homedir }),
      ...(options.host?.cpuCount === undefined ? {} : { cpuCount: options.host.cpuCount }),
    });
  }

  return openIsoboxStorage({
    kind: "idb",
    sessionId: options.sessionId,
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.idbEnvironment === undefined ? {} : { environment: options.idbEnvironment }),
  });
}

/**
 * Opens one of the browser storage tiers (`memory`, `idb`, `opfs`, or `fsa` optionally mounted over an `idb`/`opfs`/`memory` base store).
 */
export async function openIsoboxStorage(
  spec: Readonly<IsoboxStorageSpec> = { kind: "memory" },
): Promise<OpenedIsoboxStorage> {
  if (spec.kind === "memory") {
    const mem = createMemoryProvider(spec);
    const fs = attachNoopOnChange(mem.async.fs);

    return {
      storageKind: "memory",
      id: spec.id ?? "memory",
      fs,
      provider: { ...mem.async, fs },
      syncFs: mem.sync.fs,
      syncExec: mem.sync.exec,
      close: () => undefined,
    };
  }

  if (spec.kind === "idb") {
    const idb = await openIdbSession(spec.sessionId, {
      ...(spec.host === undefined ? {} : { host: spec.host }),
      ...(spec.environment === undefined ? {} : { environment: spec.environment }),
    });

    return {
      storageKind: "idb",
      id: idb.id,
      fs: idb.fs,
      provider: idb,
      close: () => {
        idb.disconnect();
      },
    };
  }

  if (spec.kind === "opfs") {
    const opfs = await openOpfsSession(spec.sessionId, {
      ...(spec.host === undefined ? {} : { host: spec.host }),
      ...(spec.environment === undefined ? {} : { environment: spec.environment }),
      ...(spec.preference === undefined ? {} : { preference: spec.preference }),
    });

    return {
      storageKind: "opfs",
      id: opfs.id,
      fs: opfs.fs,
      provider: opfs,
      close: () => {
        opfs.close();
      },
    };
  }

  const localProvider =
    spec.handle !== undefined
      ? createFsaProvider(spec.handle, {
          id: spec.localId ?? spec.sessionId,
          ...(spec.host === undefined ? {} : { host: spec.host }),
          ...(spec.skipPermissionCheck === undefined
            ? {}
            : { skipPermissionCheck: spec.skipPermissionCheck }),
        })
      : await openStoredDirectorySession(spec.localId ?? spec.sessionId, {
          ...(spec.host === undefined ? {} : { host: spec.host }),
          ...(spec.requestPermission === undefined
            ? {}
            : { requestPermission: spec.requestPermission }),
          ...(spec.environment === undefined ? {} : { environment: spec.environment }),
        });

  if (spec.mountPath === undefined && spec.baseStorage === undefined) {
    return {
      storageKind: "fsa",
      id: spec.sessionId,
      fs: localProvider.fs,
      provider: localProvider,
      close: () => {
        localProvider.close();
      },
    };
  }

  const base = await openBaseOverlayStore(spec.baseStorage ?? "idb", spec);
  const mountPath = resolveFrom("/", spec.mountPath ?? "/work");
  const mounted = createMountedFileSystem({
    base: base.fs,
    mountPath,
    mounted: localProvider.fs,
  });

  return {
    storageKind: "fsa",
    id: spec.sessionId,
    fs: mounted,
    provider: {
      fs: mounted,
      exec: base.provider.exec,
      process: base.provider.process,
      net: base.provider.net,
    },
    close: () => {
      mounted.unmount();
      localProvider.close();
      base.close();
    },
  };
}
