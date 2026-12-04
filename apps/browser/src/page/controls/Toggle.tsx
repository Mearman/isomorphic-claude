import type { ReactElement } from "react";
import {
  Toggle as MantineToggle,
  type ElementProps,
  type ToggleProps as MantineToggleProps,
} from "@mantine/core";
import { toggle } from "./controls.css.ts";

/** The properties of a {@link Toggle}: those of Mantine's toggle button, which this component styles. */
export type ToggleProps = Omit<
  MantineToggleProps,
  "autoWidth" | "className" | "classNames" | "style" | "styles" | "vars"
> &
  ElementProps<"button", "color" | "style">;

/** A button that stays pressed until it is pressed again: it states a choice between on and off, and a screen reader announces it as pressed or not. */
export function Toggle(props: ToggleProps): ReactElement {
  return <MantineToggle {...props} autoWidth classNames={{ root: toggle }} />;
}
