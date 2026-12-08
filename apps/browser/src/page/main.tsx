import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MantineProvider } from "@mantine/core";
import "@mantine/core/styles.css";
import rawAppVersion from "virtual:app-version";
import { App } from "./App.tsx";
import { appVersionSchema, buildKeyOf } from "./app-version.ts";
import { applyAppUpdate, createUpdateChecker } from "./auto-update.ts";
import { codeFromSearch } from "claude-runtime/host/scenario.ts";
import type { SessionStorageKind } from "claude-runtime/host/machine.ts";
import {
  pickLocalDirectory,
  restoreDirectoryMount,
  saveDirectoryHandle,
  supportsDirectoryPicker,
  supportsOpfs,
} from "isobox/capabilities.ts";
import { createIsobox } from "isobox/isobox.ts";
import type { FsaDirectoryHandle } from "isobox/index.ts";
import { detectRelayCapabilities, ensureCrossOriginIsolation } from "./isolation.ts";
import { createPageLister, createPageLoader } from "./latest/loader.ts";
import { createPageSession } from "./persistence.ts";
import { resolveThemeVariables, theme } from "./theme.ts";

if (!(await ensureCrossOriginIsolation())) {
  const root = document.getElementById("root");
  if (root === null) throw new Error("index.html has no #root element");
  /** The session a tab opens is named in the address (`?session=name`); tabs with the same name share it. */
  const searchParams = new URLSearchParams(window.location.search);
  const sessionName = searchParams.get("session") ?? "default";
  const wantsOpfs = searchParams.get("storage") === "opfs";
  const openMountedSession = async (
    name: string,
    handle: Readonly<FsaDirectoryHandle>,
  ): Promise<ReturnType<typeof createPageSession>> => {
    const box = await createIsobox({
      storage: {
        kind: "fsa",
        sessionId: name,
        handle,
        mountPath: "/work",
        baseStorage: "idb",
      },
    });

    return createPageSession({ id: name, fs: box.fs });
  };
  const openStored = async (
    name: string,
    storage: SessionStorageKind,
  ): Promise<ReturnType<typeof createPageSession>> => {
    if (storage === "opfs") {
      const box = await createIsobox({ storage: { kind: "opfs", sessionId: name } });

      return createPageSession({ id: name, fs: box.fs });
    }
    if (storage === "fsa") {
      const restored = await restoreDirectoryMount(name, { mode: "readwrite" });
      if (restored?.permission === "granted") {
        return openMountedSession(name, restored.record.handle);
      }
    }
    const box = await createIsobox({ storage: { kind: "idb", sessionId: name } });

    return createPageSession({ id: name, fs: box.fs });
  };
  const initialStorage: SessionStorageKind = wantsOpfs && (await supportsOpfs()) ? "opfs" : "idb";
  const [session, relay] = await Promise.all([
    openStored(sessionName, initialStorage),
    detectRelayCapabilities(),
  ]);
  const appVersion = appVersionSchema.parse(rawAppVersion);
  const checkForUpdate = createUpdateChecker({ current: appVersion });
  createRoot(root).render(
    <StrictMode>
      <MantineProvider
        theme={theme}
        cssVariablesResolver={resolveThemeVariables}
        defaultColorScheme="auto"
      >
        <App
          loadCode={createPageLoader()}
          listReleases={createPageLister()}
          initialCode={codeFromSearch(window.location.search)}
          initialStorage={initialStorage}
          hasLocalDirectory={supportsDirectoryPicker()}
          onPickDirectory={async (name) => {
            const handle = await pickLocalDirectory({ id: name, mode: "readwrite" });
            await saveDirectoryHandle(name, handle);
            const mounted = await openMountedSession(name, handle);

            return { name: handle.name, session: mounted };
          }}
          onRestoreDirectory={async (name, request) => {
            const restored = await restoreDirectoryMount(name, {
              mode: "readwrite",
              ...(request === undefined ? {} : { request }),
            });
            if (restored === undefined) return undefined;
            if (restored.permission === "granted") {
              return {
                name: restored.record.name,
                permission: "granted",
                session: await openMountedSession(name, restored.record.handle),
              };
            }

            return { name: restored.record.name, permission: restored.permission };
          }}
          session={session}
          openSession={async (name, storage = initialStorage) => openStored(name, storage)}
          hasRelay={relay.hasRelay}
          hasGateway={relay.hasGateway}
          appVersion={appVersion}
          checkForUpdate={checkForUpdate}
          applyUpdate={(target) => {
            void applyAppUpdate({ targetKey: buildKeyOf(target) });
          }}
        />
      </MantineProvider>
    </StrictMode>,
  );
}
