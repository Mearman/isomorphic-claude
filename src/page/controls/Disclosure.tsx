import type { ReactElement, ReactNode } from "react";
import {
  Button as AriaButton,
  Disclosure as AriaDisclosure,
  DisclosurePanel,
  type DisclosureProps as AriaDisclosureProps,
} from "react-aria-components";
import { disclosureTrigger } from "./controls.css.ts";

/** The properties of a {@link Disclosure}. */
export interface DisclosureProps extends Omit<
  AriaDisclosureProps,
  "className" | "style" | "children"
> {
  /** What is always in view and opens the rest when pressed. */
  readonly summary: ReactNode;
  readonly children: ReactNode;
  /** The look of the whole disclosure, which a caller sets to mark a state. */
  readonly className?: string;
  /** The look of the panel that opens. */
  readonly panelClassName?: string;
}

/** A summary that opens to show more beneath it, and closes again. */
export function Disclosure({
  summary,
  children,
  className,
  panelClassName,
  ...rest
}: DisclosureProps): ReactElement {
  return (
    <AriaDisclosure {...rest} {...(className === undefined ? {} : { className })}>
      <AriaButton className={disclosureTrigger} slot="trigger">
        {summary}
      </AriaButton>
      <DisclosurePanel {...(panelClassName === undefined ? {} : { className: panelClassName })}>
        {children}
      </DisclosurePanel>
    </AriaDisclosure>
  );
}
