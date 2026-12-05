/**
 * Egress redaction ensuring host secrets (API keys, OAuth tokens, gateway tokens, private keys) are never echoed into opaque preview frames.
 */

const REDACTED_MARKER = "[REDACTED]";
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** Built-in token/key patterns redacted from preview broker responses by default. */
export const DEFAULT_SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/gu,
  /sk-[A-Za-z0-9_-]{16,}/gu,
  /gh[pousr]_[A-Za-z0-9_]{12,}/gu,
  /github_pat_[A-Za-z0-9_]{16,}/gu,
  /xox[baprs]-[A-Za-z0-9-]{10,}/gu,
  /AKIA[0-9A-Z]{16}/gu,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gu,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
];

/** Configuration for {@link createEgressRedactor}. */
export interface RedactionConfig {
  readonly secretValues?: readonly string[];
  readonly secretPatterns?: readonly RegExp[];
  readonly marker?: string;
}

/** Function scrubbing secrets from strings, typed arrays, and structured payloads. */
export interface EgressRedactor {
  readonly redactText: (text: string) => string;
  readonly redactBytes: (bytes: Readonly<Uint8Array>) => Uint8Array<ArrayBuffer>;
  readonly redactValue: (value: unknown) => unknown;
}

function cloneGlobalRegex(pattern: Readonly<RegExp>): RegExp {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;

  return new RegExp(pattern.source, flags);
}

/** Creates an {@link EgressRedactor} scrubbing explicit secret strings and token regexes. */
export function createEgressRedactor(config: Readonly<RedactionConfig> = {}): EgressRedactor {
  const marker = config.marker ?? REDACTED_MARKER;
  const literals = (config.secretValues ?? [])
    .filter((item) => item.length > 0)
    .sort((a, b) => b.length - a.length);
  const patterns = [...DEFAULT_SECRET_PATTERNS, ...(config.secretPatterns ?? [])];

  const redactText = (text: string): string => {
    let out = text;
    for (const secret of literals) {
      if (out.includes(secret)) {
        out = out.split(secret).join(marker);
      }
    }
    for (const pattern of patterns) {
      out = out.replace(cloneGlobalRegex(pattern), marker);
    }

    return out;
  };

  const redactBytes = (bytes: Readonly<Uint8Array>): Uint8Array<ArrayBuffer> => {
    const decoded = UTF8_DECODER.decode(bytes);
    const cleaned = redactText(decoded);
    if (cleaned === decoded) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);

      return copy;
    }

    return UTF8_ENCODER.encode(cleaned);
  };

  const redactValue = (value: unknown): unknown => {
    if (typeof value === "string") return redactText(value);
    if (value instanceof Uint8Array) return redactBytes(value);
    if (Array.isArray(value)) return value.map((item) => redactValue(item));
    if (typeof value === "object" && value !== null) {
      const entries = Object.entries(value).map(([k, v]) => [k, redactValue(v)] as const);

      return Object.fromEntries(entries);
    }

    return value;
  };

  return { redactText, redactBytes, redactValue };
}
