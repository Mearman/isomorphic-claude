import { useId, type ReactElement } from "react";
import {
  Box,
  Combobox,
  ComboboxChevron,
  ComboboxDropdown,
  ComboboxOption,
  ComboboxOptions,
  ComboboxTarget,
  InputBase,
  InputLabel,
  useCombobox,
} from "@mantine/core";
import {
  choiceItem,
  choiceList,
  choicePopover,
  choiceTrigger,
  choiceWrapper,
  field,
  fieldLabel,
} from "./controls.css.ts";

/** Width reserved on the right of the trigger for the chevron indicator. */
const CHEVRON_SECTION_WIDTH = 20;

/** Gap in pixels between the trigger button and the options dropdown. */
const DROPDOWN_OFFSET = 4;

/** The properties of a {@link Choice}. */
export interface ChoiceProps<Value extends string> {
  /** The visible label, shown beside the control. */
  readonly label: string;
  /** The id of the button that opens the list, which a test or a script drives. */
  readonly triggerId?: string;
  /** The values to choose from, in the order shown. */
  readonly values: readonly Value[];
  readonly value: Value;
  /** Called with the value a person picks. */
  readonly onChange: (value: Value) => void;
}

/** One value from a short list, picked from a list that opens when the control is pressed. */
export function Choice<Value extends string>({
  label,
  triggerId,
  values,
  value,
  onChange,
}: ChoiceProps<Value>): ReactElement {
  const generatedId = useId();
  const buttonId = triggerId ?? generatedId;
  const labelId = `${buttonId}-label`;
  const combobox = useCombobox({
    onDropdownClose: () => {
      combobox.resetSelectedOption();
    },
  });

  return (
    <Combobox
      store={combobox}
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
      <Box className={field}>
        <InputLabel id={labelId} htmlFor={buttonId} className={fieldLabel}>
          {label}
        </InputLabel>
        <ComboboxTarget targetType="button" withAriaAttributes={false}>
          <InputBase
            id={buttonId}
            component="button"
            type="button"
            size="xs"
            pointer
            rightSection={<ComboboxChevron size="xs" />}
            rightSectionWidth={CHEVRON_SECTION_WIDTH}
            rightSectionPointerEvents="none"
            classNames={{ wrapper: choiceWrapper, input: choiceTrigger }}
            aria-haspopup="listbox"
            aria-expanded={combobox.dropdownOpened}
            onClick={() => {
              combobox.toggleDropdown();
            }}
          >
            {value}
          </InputBase>
        </ComboboxTarget>
      </Box>
      <ComboboxDropdown className={choicePopover}>
        <ComboboxOptions labelledBy={labelId} className={choiceList}>
          {values.map((candidate) => (
            <ComboboxOption
              key={candidate}
              value={candidate}
              active={candidate === value}
              aria-selected={candidate === value}
              className={choiceItem}
            >
              {candidate}
            </ComboboxOption>
          ))}
        </ComboboxOptions>
      </ComboboxDropdown>
    </Combobox>
  );
}
