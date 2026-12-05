import type { ReactElement } from "react";
import {
  Toggle as MantineToggle,
  type ElementProps,
  type ToggleProps as MantineToggleProps,
} from "@mantine/core";

/** The properties of a {@link Toggle}: those of Mantine's toggle button, sized uniformly with other page controls. */
export type ToggleProps = Omit<
  MantineToggleProps,
  "autoWidth" | "className" | "classNames" | "style" | "styles" | "vars"
> &
  ElementProps<"button", "color" | "style">;

/** A button that stays pressed until it is pressed again: it states a choice between on and off, and a screen reader announces it as pressed or not. */
export function Toggle({ size = "xs", ...props }: ToggleProps): ReactElement {
  return <MantineToggle {...props} size={size} autoWidth />;
}
