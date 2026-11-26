import { z } from "zod";
import type { RequestSummary } from "claude-runtime/testing/mock-server.ts";
import type { RunView } from "./types.ts";

/** An OTLP/JSON attribute: a key and a value of one of the any-value kinds, of which a case reads only the text ones. */
const attributeSchema = z.object({
  key: z.string(),
  value: z.looseObject({ stringValue: z.string().optional() }),
});

const attributesSchema = z.array(attributeSchema).optional();

/** The parts of an OTLP/JSON export request that the cases read: each resource's attributes, and the attributes of its log records, metric data points and spans, with each span's event names. */
const exportSchema = z.looseObject({
  resourceLogs: z
    .array(
      z.looseObject({
        resource: z.looseObject({ attributes: attributesSchema }).optional(),
        scopeLogs: z
          .array(
            z.looseObject({
              logRecords: z.array(z.looseObject({ attributes: attributesSchema })).optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  resourceMetrics: z
    .array(
      z.looseObject({
        resource: z.looseObject({ attributes: attributesSchema }).optional(),
        scopeMetrics: z
          .array(
            z.looseObject({
              metrics: z
                .array(
                  z.looseObject({
                    sum: z
                      .looseObject({
                        dataPoints: z.array(z.looseObject({ attributes: attributesSchema })),
                      })
                      .optional(),
                  }),
                )
                .optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  resourceSpans: z
    .array(
      z.looseObject({
        resource: z.looseObject({ attributes: attributesSchema }).optional(),
        scopeSpans: z
          .array(
            z.looseObject({
              spans: z
                .array(
                  z.looseObject({
                    name: z.string(),
                    attributes: attributesSchema,
                    events: z.array(z.looseObject({ name: z.string() })).optional(),
                  }),
                )
                .optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

/** One record of an export, flattened: where it came from, its name (a log's `event.name`, a span's name) and its text attributes by key. */
export interface OtlpRecord {
  readonly kind: "resource" | "log" | "metric" | "span";
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  /** For a span, the names of its events. */
  readonly events: readonly string[];
}

/** The text attributes of an attribute list, by key. */
function textAttributes(list: z.infer<typeof attributesSchema>): Record<string, string> {
  return Object.fromEntries(
    (list ?? []).flatMap(({ key, value }) =>
      value.stringValue === undefined ? [] : [[key, value.stringValue]],
    ),
  );
}

/** Every record of one OTLP/JSON export body; none when the body is not one. */
function recordsOf(text: string): readonly OtlpRecord[] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  const parsed = exportSchema.safeParse(body);
  if (!parsed.success) return [];
  const { resourceLogs = [], resourceMetrics = [], resourceSpans = [] } = parsed.data;
  const resources = [...resourceLogs, ...resourceMetrics, ...resourceSpans].map(
    ({ resource }): OtlpRecord => ({
      kind: "resource",
      name: "",
      attributes: textAttributes(resource?.attributes),
      events: [],
    }),
  );
  const logs = resourceLogs.flatMap(({ scopeLogs = [] }) =>
    scopeLogs.flatMap(({ logRecords = [] }) =>
      logRecords.map(({ attributes }): OtlpRecord => {
        const named = textAttributes(attributes);

        return { kind: "log", name: named["event.name"] ?? "", attributes: named, events: [] };
      }),
    ),
  );
  const metrics = resourceMetrics.flatMap(({ scopeMetrics = [] }) =>
    scopeMetrics.flatMap(({ metrics: list = [] }) =>
      list.flatMap(({ sum }) =>
        (sum?.dataPoints ?? []).map(({ attributes }): OtlpRecord => ({
          kind: "metric",
          name: "",
          attributes: textAttributes(attributes),
          events: [],
        })),
      ),
    ),
  );
  const spans = resourceSpans.flatMap(({ scopeSpans = [] }) =>
    scopeSpans.flatMap(({ spans: list = [] }) =>
      list.map(({ name, attributes, events = [] }): OtlpRecord => ({
        kind: "span",
        name,
        attributes: textAttributes(attributes),
        events: events.map((event) => event.name),
      })),
    ),
  );

  return [...resources, ...logs, ...metrics, ...spans];
}

/** The OTLP export paths, under any endpoint. */
export const OTLP_EXPORT = /^\/v1\/(logs|metrics|traces)\b/u;

/** The requests of a run that are OTLP exports. */
export function exportsOf(view: Readonly<RunView>): readonly Readonly<RequestSummary>[] {
  return view.requests.filter((request) => OTLP_EXPORT.test(request.url));
}

/** Every record of every OTLP export among `requests`. */
export function otlpRecordsOf(
  requests: readonly Readonly<RequestSummary>[],
): readonly OtlpRecord[] {
  return requests
    .filter((request) => OTLP_EXPORT.test(request.url))
    .flatMap((request) => recordsOf(request.text));
}

/** Every record of every OTLP export the run sent. */
export function otlpRecords(view: Readonly<RunView>): readonly OtlpRecord[] {
  return otlpRecordsOf(view.requests);
}

/** The value of `key` on the first log record named `event`, or undefined. */
export function logAttribute(
  view: Readonly<RunView>,
  event: string,
  key: string,
): string | undefined {
  return otlpRecords(view).find((record) => record.kind === "log" && record.name === event)
    ?.attributes[key];
}
