import type { ReactElement } from "react";
import {
  Button as MantineButton,
  type ButtonProps as MantineButtonProps,
  type ElementProps,
} from "@mantine/core";
import { buttonLabel, buttonVariant } from "./controls.css.ts";

/** How much a button asks for the eye. */
export type ButtonVariant = "plain" | "primary";

/** The properties of a {@link Button}: those of Mantine's button, which this component styles. */
export interface ButtonProps
  extends
    Omit<MantineButtonProps, "className" | "classNames" | "style" | "styles" | "variant" | "vars">,
    ElementProps<"button", "color" | "disabled" | "style" | "variant"> {
  readonly variant?: ButtonVariant;
}

/** Something a person presses to act. Pressing is one event for a mouse, a touch, the keyboard and assistive technology. */
export function Button({ variant = "plain", ...rest }: ButtonProps): ReactElement {
  return (
    <MantineButton
      {...rest}
      variant={variant === "primary" ? "filled" : "default"}
      classNames={{ root: buttonVariant[variant], label: buttonLabel }}
    />
  );
}
