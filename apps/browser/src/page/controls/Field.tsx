import type { ReactElement, Ref } from "react";
import {
  Input,
  Label,
  TextArea,
  TextField,
  type TextFieldProps as AriaTextFieldProps,
} from "react-aria-components";
import { field, fieldLabel, fieldStack, input, textArea } from "./controls.css.ts";

/** What both kinds of text field take: the library's text field, which this component styles. */
interface BaseProps extends Omit<AriaTextFieldProps, "className" | "style" | "children" | "id"> {
  /** The id of the text box itself, which a test or a script drives. */
  readonly inputId?: string;
  readonly placeholder?: string;
}

/** The properties of a {@link Field}. */
export interface FieldProps extends BaseProps {
  /** The visible label, shown beside the box. */
  readonly label: string;
  /** The width of the box, in characters. */
  readonly size?: number;
}

/** The properties of a {@link TextAreaField}. */
export interface TextAreaFieldProps extends BaseProps {
  readonly inputRef?: Ref<HTMLTextAreaElement>;
}

/** The attributes the box itself takes from its field. */
function boxProps(inputId: string | undefined, placeholder: string | undefined): object {
  return {
    ...(inputId === undefined ? {} : { id: inputId }),
    ...(placeholder === undefined ? {} : { placeholder }),
  };
}

/** A line of text a person types, with its label beside it. */
export function Field({ label, inputId, placeholder, size, ...rest }: FieldProps): ReactElement {
  return (
    <TextField {...rest} className={field}>
      <Label className={fieldLabel}>{label}</Label>
      <Input
        {...boxProps(inputId, placeholder)}
        {...(size === undefined ? {} : { size })}
        className={input}
      />
    </TextField>
  );
}

/** Several lines of text a person types, in a box that grows with its text. */
export function TextAreaField({
  inputId,
  placeholder,
  inputRef,
  ...rest
}: TextAreaFieldProps): ReactElement {
  return (
    <TextField {...rest} className={fieldStack}>
      <TextArea
        {...boxProps(inputId, placeholder)}
        {...(inputRef === undefined ? {} : { ref: inputRef })}
        className={textArea}
        rows={1}
      />
    </TextField>
  );
}
