import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { createPageLoader } from "./latest/loader.ts";
import "./shell/layout.css.ts";
import "./tokens.css.ts";

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App loadLatest={createPageLoader()} />
  </StrictMode>,
);
