import type { ReactElement } from "react";
import {
  ToggleButton as AriaToggleButton,
  type ToggleButtonProps as AriaToggleButtonProps,
} from "react-aria-components";
import { toggle } from "./controls.css.ts";

/** The properties of a {@link Toggle}: those of the library's toggle button, which this component styles. */
export type ToggleProps = Omit<AriaToggleButtonProps, "className" | "style">;

/** A button that stays pressed until it is pressed again: it states a choice between on and off, and a screen reader announces it as pressed or not. */
export function Toggle(props: ToggleProps): ReactElement {
  return <AriaToggleButton {...props} className={toggle} />;
}
