import type { ReactElement } from "react";
import {
  Button as MantineButton,
  type ButtonProps as MantineButtonProps,
  type ElementProps,
} from "@mantine/core";

/** How much a button asks for the eye. */
export type ButtonVariant = "plain" | "primary";

/** The properties of a {@link Button}: those of Mantine's button, defaulted to compact size and the page's plain/primary variants. */
export interface ButtonProps
  extends
    Omit<MantineButtonProps, "className" | "classNames" | "style" | "styles" | "variant" | "vars">,
    ElementProps<"button", "color" | "disabled" | "style" | "variant"> {
  readonly variant?: ButtonVariant;
}

/** Something a person presses to act. Pressing is one event for a mouse, a touch, the keyboard and assistive technology. */
export function Button({ variant = "plain", size = "xs", ...rest }: ButtonProps): ReactElement {
  return (
    <MantineButton {...rest} size={size} variant={variant === "primary" ? "filled" : "default"} />
  );
}
