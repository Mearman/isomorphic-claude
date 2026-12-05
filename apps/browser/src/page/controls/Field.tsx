import { useId, type ReactElement, type Ref } from "react";
import {
  Group,
  Text,
  Textarea as MantineTextarea,
  TextInput as MantineTextInput,
  type TextareaProps as MantineTextareaProps,
  type TextInputProps as MantineTextInputProps,
} from "@mantine/core";

/** Gap between an inline field label and its input control. */
const LABEL_GAP = 6;
/** Minimum visible row count for autosizing multi-line fields. */
const MIN_ROWS = 1;
/** Maximum visible row count before an autosizing multi-line field scrolls internally. */
const MAX_ROWS = 10;

/** The properties of a {@link Field}. */
export interface FieldProps extends Omit<
  MantineTextInputProps,
  "className" | "classNames" | "onChange" | "size" | "style" | "styles" | "vars"
> {
  /** The visible label, shown beside the box. */
  readonly label: string;
  /** The id of the text box itself, which a test or a script drives. */
  readonly inputId?: string;
  /** The width of the box, in characters. */
  readonly size?: number;
  readonly onChange?: (value: string) => void;
}

/** The properties of a {@link TextAreaField}. */
export interface TextAreaFieldProps extends Omit<
  MantineTextareaProps,
  "className" | "classNames" | "onChange" | "style" | "styles" | "vars"
> {
  /** The id of the text box itself, which a test or a script drives. */
  readonly inputId?: string;
  readonly inputRef?: Ref<HTMLTextAreaElement>;
  readonly onChange?: (value: string) => void;
}

/** A line of text a person types, with its label inline beside it. */
export function Field({ label, inputId, size, onChange, ...rest }: FieldProps): ReactElement {
  const generatedId = useId();
  const resolvedId = inputId ?? generatedId;

  return (
    <Group gap={LABEL_GAP} wrap="wrap" align="center" maw="100%" miw={0}>
      <Text component="label" htmlFor={resolvedId} size="xs" c="dimmed" textWrap="nowrap">
        {label}
      </Text>
      <MantineTextInput
        {...rest}
        id={resolvedId}
        size="xs"
        maw="100%"
        miw={0}
        {...(size === undefined ? {} : { inputSize: String(size) })}
        {...(onChange === undefined
          ? {}
          : {
              onChange: (event) => {
                onChange(event.currentTarget.value);
              },
            })}
      />
    </Group>
  );
}

/** Several lines of text a person types, in a box that grows with its text. */
export function TextAreaField({
  inputId,
  inputRef,
  onChange,
  ...rest
}: TextAreaFieldProps): ReactElement {
  return (
    <MantineTextarea
      {...rest}
      variant="unstyled"
      autosize
      minRows={MIN_ROWS}
      maxRows={MAX_ROWS}
      flex={1}
      miw={0}
      {...(inputId === undefined ? {} : { id: inputId })}
      {...(inputRef === undefined ? {} : { ref: inputRef })}
      {...(onChange === undefined
        ? {}
        : {
            onChange: (event) => {
              onChange(event.currentTarget.value);
            },
          })}
    />
  );
}
