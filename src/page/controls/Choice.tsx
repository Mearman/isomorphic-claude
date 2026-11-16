import type { ReactElement } from "react";
import {
  Button,
  Label,
  ListBox,
  ListBoxItem,
  Popover,
  Select,
  SelectValue,
  type Key,
} from "react-aria-components";
import {
  choiceItem,
  choiceList,
  choicePopover,
  choiceTrigger,
  field,
  fieldLabel,
} from "./controls.css.ts";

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
  const pick = (key: Key | null): void => {
    const picked = values.find((candidate) => candidate === key);
    if (picked !== undefined) onChange(picked);
  };

  return (
    <Select className={field} value={value} onChange={pick}>
      <Label className={fieldLabel}>{label}</Label>
      <Button className={choiceTrigger} {...(triggerId === undefined ? {} : { id: triggerId })}>
        <SelectValue />
      </Button>
      <Popover className={choicePopover}>
        <ListBox className={choiceList}>
          {values.map((candidate) => (
            <ListBoxItem key={candidate} id={candidate} className={choiceItem}>
              {candidate}
            </ListBoxItem>
          ))}
        </ListBox>
      </Popover>
    </Select>
  );
}
