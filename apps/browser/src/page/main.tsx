import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { codeFromSearch } from "claude-runtime/host/scenario.ts";
import { openSession } from "provider-idb/session.ts";
import { createPageLister, createPageLoader } from "./latest/loader.ts";
import { createPageSession } from "./persistence.ts";
import "./shell/layout.css.ts";
import "./tokens.css.ts";

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");
/** The session a tab opens is named in the address (`?session=name`); tabs with the same name share it. */
const sessionName = new URLSearchParams(window.location.search).get("session") ?? "default";
const session = createPageSession(await openSession(sessionName));
createRoot(root).render(
  <StrictMode>
    <App
      loadCode={createPageLoader()}
      listReleases={createPageLister()}
      initialCode={codeFromSearch(window.location.search)}
      session={session}
      openSession={async (name) => createPageSession(await openSession(name))}
    />
  </StrictMode>,
);
