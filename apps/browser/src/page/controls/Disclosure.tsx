import { useId, type ReactElement, type ReactNode } from "react";
import { Box, Collapse, UnstyledButton, type BoxProps } from "@mantine/core";
import { useUncontrolled } from "@mantine/hooks";

/** Opacity applied to the summary trigger when toggling is disabled. */
const DISABLED_OPACITY = 0.45;
/** Compact padding around the clickable summary button. */
const TRIGGER_PADDING = 2;

/** The properties of a {@link Disclosure}. */
export interface DisclosureProps extends Omit<
  BoxProps,
  "children" | "className" | "style" | "vars"
> {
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
}

/** A summary that opens to show more beneath it, and closes again. */
export function Disclosure({
  summary,
  children,
  expanded,
  defaultExpanded,
  onExpandedChange,
  disabled = false,
  ...boxProps
}: DisclosureProps): ReactElement {
  const panelId = useId();
  const [isExpanded, setExpanded] = useUncontrolled({
    ...(expanded === undefined ? {} : { value: expanded }),
    ...(defaultExpanded === undefined ? {} : { defaultValue: defaultExpanded }),
    finalValue: false,
    ...(onExpandedChange === undefined ? {} : { onChange: onExpandedChange }),
  });

  return (
    <Box {...boxProps}>
      <UnstyledButton
        fz="inherit"
        ff="inherit"
        c="inherit"
        p={TRIGGER_PADDING}
        bdrs="xs"
        opacity={disabled ? DISABLED_OPACITY : undefined}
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
      >
        {children}
      </Collapse>
    </Box>
  );
}
