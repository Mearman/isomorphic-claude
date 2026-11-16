import type { ReactElement } from "react";
import { Button as AriaButton, type ButtonProps as AriaButtonProps } from "react-aria-components";
import { buttonVariant } from "./controls.css.ts";

/** How much a button asks for the eye. */
export type ButtonVariant = "plain" | "primary";

/** The properties of a {@link Button}: those of the library's button, which this component styles. */
export interface ButtonProps extends Omit<AriaButtonProps, "className" | "style"> {
  readonly variant?: ButtonVariant;
}

/** Something a person presses to act. Pressing is one event for a mouse, a touch, the keyboard and assistive technology. */
export function Button({ variant = "plain", ...rest }: ButtonProps): ReactElement {
  return <AriaButton {...rest} className={buttonVariant[variant]} />;
}
