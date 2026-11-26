/** One tool a Messages request offers, as the mock reads it: the fields it names, and any others as sent. */
export interface OfferedTool {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly input_schema?:
    { readonly properties?: Readonly<Record<string, unknown>> | undefined } | undefined;
  readonly [field: string]: unknown;
}

/** What the mock records of the tools a request offers, each by tool name. */
export interface ToolSummary {
  /** The names of the offered tools, in order. */
  readonly toolNames: readonly string[];
  /** The input properties each tool declares. */
  readonly toolInputs: Readonly<Record<string, readonly string[]>>;
  /** The length of each tool's description. */
  readonly toolDescriptionLengths: Readonly<Record<string, number>>;
  /** Each tool's description. */
  readonly toolDescriptions: Readonly<Record<string, string>>;
  /** The fields of each tool's definition other than its name, description and input schema, as sent: such as `eager_input_streaming`. */
  readonly toolOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/** The fields of a tool definition that the summary records on their own. */
const NAMED_FIELDS: ReadonlySet<string> = new Set(["name", "description", "input_schema"]);

/** Summarises the tools a request offers; a tool with no name is left out. */
export function summariseTools(tools: readonly OfferedTool[]): ToolSummary {
  const named = tools.flatMap((tool) =>
    tool.name === undefined ? [] : [{ name: tool.name, tool }],
  );

  return {
    toolNames: named.map(({ name }) => name),
    toolInputs: Object.fromEntries(
      named.map(({ name, tool }) => [name, Object.keys(tool.input_schema?.properties ?? {})]),
    ),
    toolDescriptionLengths: Object.fromEntries(
      named.map(({ name, tool }) => [name, tool.description?.length ?? 0]),
    ),
    toolDescriptions: Object.fromEntries(
      named.map(({ name, tool }) => [name, tool.description ?? ""]),
    ),
    toolOptions: Object.fromEntries(
      named.map(({ name, tool }) => [
        name,
        Object.fromEntries(Object.entries(tool).filter(([field]) => !NAMED_FIELDS.has(field))),
      ]),
    ),
  };
}
