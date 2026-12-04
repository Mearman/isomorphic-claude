import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MantineProvider } from "@mantine/core";
import "@mantine/core/styles.css";
import rawAppVersion from "virtual:app-version";
import { App } from "./App.tsx";
import { appVersionSchema, buildKeyOf } from "./app-version.ts";
import { applyAppUpdate, createUpdateChecker } from "./auto-update.ts";
import { codeFromSearch } from "claude-runtime/host/scenario.ts";
import { openSession } from "provider-idb/session.ts";
import { detectRelay, ensureCrossOriginIsolation } from "./isolation.ts";
import { createPageLister, createPageLoader } from "./latest/loader.ts";
import { createPageSession } from "./persistence.ts";
import { resolveThemeVariables, theme } from "./theme.ts";
import "./shell/layout.css.ts";
import "./tokens.css.ts";

if (!(await ensureCrossOriginIsolation())) {
  const root = document.getElementById("root");
  if (root === null) throw new Error("index.html has no #root element");
  /** The session a tab opens is named in the address (`?session=name`); tabs with the same name share it. */
  const sessionName = new URLSearchParams(window.location.search).get("session") ?? "default";
  const [session, hasRelay] = await Promise.all([
    openSession(sessionName).then(createPageSession),
    detectRelay(),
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
          session={session}
          openSession={async (name) => createPageSession(await openSession(name))}
          hasRelay={hasRelay}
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
