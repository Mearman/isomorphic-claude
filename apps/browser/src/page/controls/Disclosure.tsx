import { useId, type ReactElement, type ReactNode } from "react";
import { Box, Collapse, UnstyledButton } from "@mantine/core";
import { useUncontrolled } from "@mantine/hooks";
import { disclosureTrigger } from "./controls.css.ts";

/** The properties of a {@link Disclosure}. */
export interface DisclosureProps {
  /** What is always in view and opens the rest when pressed. */
  readonly summary: ReactNode;
  readonly children: ReactNode;
  /** Controlled expanded state. */
  readonly expanded?: boolean;
  /** Whether the disclosure starts open when uncontrolled. */
  readonly defaultExpanded?: boolean;
  /** Called when the expanded state changes. */
  readonly onExpandedChange?: (expanded: boolean) => void;
  /** Disables toggling the disclosure. */
  readonly disabled?: boolean;
  /** The look of the whole disclosure, which a caller sets to mark a state. */
  readonly className?: string;
  /** The look of the panel that opens. */
  readonly panelClassName?: string;
}

/** A summary that opens to show more beneath it, and closes again. */
export function Disclosure({
  summary,
  children,
  expanded,
  defaultExpanded,
  onExpandedChange,
  disabled = false,
  className,
  panelClassName,
}: DisclosureProps): ReactElement {
  const panelId = useId();
  const [isExpanded, setExpanded] = useUncontrolled({
    ...(expanded === undefined ? {} : { value: expanded }),
    ...(defaultExpanded === undefined ? {} : { defaultValue: defaultExpanded }),
    finalValue: false,
    ...(onExpandedChange === undefined ? {} : { onChange: onExpandedChange }),
  });

  return (
    <Box {...(className === undefined ? {} : { className })}>
      <UnstyledButton
        className={disclosureTrigger}
        disabled={disabled}
        aria-expanded={isExpanded}
        aria-controls={panelId}
        onClick={() => {
          setExpanded(!isExpanded);
        }}
      >
        {summary}
      </UnstyledButton>
      <Collapse
        id={panelId}
        expanded={isExpanded}
        keepMounted
        keepMountedMode="display-none"
        transitionDuration={0}
        {...(panelClassName === undefined ? {} : { className: panelClassName })}
      >
        {children}
      </Collapse>
    </Box>
  );
}
