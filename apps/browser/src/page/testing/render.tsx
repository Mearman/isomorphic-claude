import { MantineProvider } from "@mantine/core";
import { render, type RenderOptions, type RenderResult } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { resolveThemeVariables, theme } from "../theme.ts";

/** Wraps rendered components in the page's Mantine provider configured for deterministic unit tests. */
function PageTestProvider({ children }: { readonly children: ReactNode }): ReactElement {
  return (
    <MantineProvider
      theme={theme}
      cssVariablesResolver={resolveThemeVariables}
      defaultColorScheme="light"
      withCssVariables={false}
      withGlobalClasses={false}
      env="test"
    >
      {children}
    </MantineProvider>
  );
}

/** Renders a React element inside {@link PageTestProvider} for jsdom unit tests. */
export function renderWithMantine(
  ui: ReactElement,
  options?: Omit<RenderOptions, "wrapper">,
): RenderResult {
  return render(ui, { wrapper: PageTestProvider, ...options });
}
