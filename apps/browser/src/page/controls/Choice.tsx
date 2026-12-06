import { useId, type ReactElement } from "react";
import {
  Combobox,
  ComboboxChevron,
  ComboboxDropdown,
  ComboboxOption,
  ComboboxOptions,
  ComboboxTarget,
  Group,
  InputBase,
  Text,
  useCombobox,
} from "@mantine/core";

/** Width reserved on the right of the trigger for the chevron indicator. */
const CHEVRON_SECTION_WIDTH = 22;
/** Gap in pixels between the trigger button and the options dropdown. */
const DROPDOWN_OFFSET = 4;
/** Gap between the inline label and the trigger button. */
const LABEL_GAP = 6;
/** Font weight highlighting the active option inside the dropdown. */
const ACTIVE_FONT_WEIGHT = 600;

/** The properties of a {@link Choice}. */
export interface ChoiceProps<Value extends string> {
  /** The visible label, shown beside the control. */
  readonly label: string;
  /** The id of the button that opens the list, which a test or a script drives. */
  readonly triggerId?: string;
  /** The values to choose from, in the order shown. */
  readonly values: readonly Value[];
  readonly value: Value;
  /** Optional display labels keyed by value; falls back to the raw value when omitted. */
  readonly labels?: Readonly<Record<Value, string>>;
  /** Called with the value a person picks. */
  readonly onChange: (value: Value) => void;
}

/** One value from a short list, picked from a list that opens when the control is pressed. */
export function Choice<Value extends string>({
  label,
  triggerId,
  values,
  value,
  labels,
  onChange,
}: ChoiceProps<Value>): ReactElement {
  const generatedId = useId();
  const buttonId = triggerId ?? generatedId;
  const labelId = `${buttonId}-label`;
  const valueId = `${buttonId}-value`;
  const combobox = useCombobox({
    onDropdownClose: () => {
      combobox.resetSelectedOption();
    },
  });

  return (
    <Combobox
      store={combobox}
      size="xs"
      keepMounted={false}
      width="max-content"
      position="bottom-start"
      offset={DROPDOWN_OFFSET}
      onOptionSubmit={(picked) => {
        const match = values.find((candidate) => candidate === picked);
        if (match !== undefined) onChange(match);
        combobox.closeDropdown();
      }}
    >
      <Group gap={LABEL_GAP} wrap="nowrap" align="center">
        <Text
          component="label"
          id={labelId}
          htmlFor={buttonId}
          size="xs"
          c="dimmed"
          textWrap="nowrap"
        >
          {label}
        </Text>
        <ComboboxTarget targetType="button" withAriaAttributes={false}>
          <InputBase
            id={buttonId}
            component="button"
            type="button"
            size="xs"
            pointer
            miw="max-content"
            rightSection={<ComboboxChevron size="xs" />}
            rightSectionWidth={CHEVRON_SECTION_WIDTH}
            rightSectionPointerEvents="none"
            aria-haspopup="listbox"
            aria-expanded={combobox.dropdownOpened}
            aria-labelledby={`${labelId} ${valueId}`}
            data-value={value}
            onClick={() => {
              combobox.toggleDropdown();
            }}
          >
            <Text component="span" id={valueId} inherit>
              {labels?.[value] ?? value}
            </Text>
          </InputBase>
        </ComboboxTarget>
      </Group>
      <ComboboxDropdown>
        <ComboboxOptions labelledBy={labelId}>
          {values.map((candidate) => (
            <ComboboxOption
              key={candidate}
              value={candidate}
              data-value={candidate}
              active={candidate === value}
              aria-selected={candidate === value}
              fw={candidate === value ? ACTIVE_FONT_WEIGHT : undefined}
            >
              {labels?.[candidate] ?? candidate}
            </ComboboxOption>
          ))}
        </ComboboxOptions>
      </ComboboxDropdown>
    </Combobox>
  );
}
