import type { ReactElement, Ref } from "react";
import {
  Textarea as MantineTextarea,
  TextInput as MantineTextInput,
  type TextareaProps as MantineTextareaProps,
  type TextInputProps as MantineTextInputProps,
} from "@mantine/core";
import { field, fieldLabel, fieldStack, input, textArea } from "./controls.css.ts";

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
  "className" | "classNames" | "onChange" | "size" | "style" | "styles" | "vars"
> {
  /** The id of the text box itself, which a test or a script drives. */
  readonly inputId?: string;
  readonly inputRef?: Ref<HTMLTextAreaElement>;
  readonly onChange?: (value: string) => void;
}

/** A line of text a person types, with its label beside it. */
export function Field({ label, inputId, size, onChange, ...rest }: FieldProps): ReactElement {
  return (
    <MantineTextInput
      {...rest}
      label={label}
      {...(inputId === undefined ? {} : { id: inputId })}
      {...(size === undefined ? {} : { inputSize: String(size) })}
      {...(onChange === undefined
        ? {}
        : {
            onChange: (event) => {
              onChange(event.currentTarget.value);
            },
          })}
      classNames={{ root: field, label: fieldLabel, input }}
    />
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
      rows={1}
      {...(inputId === undefined ? {} : { id: inputId })}
      {...(inputRef === undefined ? {} : { ref: inputRef })}
      {...(onChange === undefined
        ? {}
        : {
            onChange: (event) => {
              onChange(event.currentTarget.value);
            },
          })}
      classNames={{ root: fieldStack, wrapper: fieldStack, input: textArea }}
    />
  );
}
