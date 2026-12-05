/**
 * Host-side `MessageChannel` policy broker enforcing fail-closed path scoping, command/operation allowlists, secret egress redaction, and instant `port.close()` revocation.
 */
import { isProviderError, providerError } from "providers-contract/errors.ts";
import { resolveFrom, segmentsOf } from "providers-contract/paths.ts";
import type { AsyncCapability } from "providers-contract/provider.ts";
import { createEgressRedactor, type RedactionConfig } from "./redaction.ts";
import type { PreviewToolDefinition, WebMcpRegistry } from "./webmcp.ts";

const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();
const MAX_SYMLINK_HOPS = 40;
const BASE_HOST_RADIX = 10;
const DEFAULT_TOOL_TIMEOUT_MS = 10_000;

/** Operation identifiers enforced by the preview policy broker allowlist. */
export type PreviewOperation =
  | "fs.readFile"
  | "fs.readdir"
  | "fs.stat"
  | "fs.writeFile"
  | "exec.run"
  | "vm.fetch"
  | "tools.register"
  | "tools.unregister";

/** Guest HTTP fetch request routed through `vm.fetch` (e.g., Unkernel vsock HTTP preview). */
export interface GuestFetchRequest {
  readonly url: string;
  readonly method: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Guest HTTP response returned over the broker port after egress redaction. */
export interface GuestFetchResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

/** Audit record emitted whenever the broker permits or rejects a sandbox request. */
export interface BrokerAuditEvent {
  readonly op: string;
  readonly allowed: boolean;
  readonly reason?: string;
  readonly target?: string;
}

/** Security policy governing what an opaque preview iframe may access over its `MessagePort`. */
export interface PreviewPolicy {
  readonly allowedOperations: ReadonlySet<PreviewOperation>;
  readonly allowedRoots: readonly string[];
  readonly allowWriteRoots?: readonly string[];
  readonly allowedCommands?: readonly string[];
  readonly allowedGuestHosts?: readonly string[];
  readonly redaction?: RedactionConfig;
  readonly toolTimeoutMs?: number;
  readonly onAudit?: (event: BrokerAuditEvent) => void;
}

/** Options configuring {@link createPolicyBroker}. */
export interface PolicyBrokerOptions {
  readonly port: MessagePort;
  readonly policy: PreviewPolicy;
  readonly fs?: AsyncCapability<"fs">;
  readonly exec?: AsyncCapability<"exec">;
  readonly guestFetch?: (request: GuestFetchRequest) => Promise<GuestFetchResponse>;
  readonly webMcp?: WebMcpRegistry;
}

/** Live policy broker bound to the host end of a `MessageChannel` port. */
export interface PolicyBroker {
  readonly isRevoked: () => boolean;
  readonly revoke: () => void;
}

const DEFAULT_ALLOWED_GUEST_HOSTS = new Set(["guest.local", "localhost", "127.0.0.1"]);

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const val = record[key];

  return typeof val === "string" ? val : undefined;
}

function readOptionalStringArray(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string[] | undefined {
  const val = record[key];
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) return undefined;

  return val;
}

function readStringRecord(
  record: Readonly<Record<string, unknown>>,
  key: string,
): Record<string, string> {
  const raw = record[key];
  if (!isPlainRecord(raw)) return {};
  const entries = Object.entries(raw).filter(
    (pair): pair is [string, string] => typeof pair[1] === "string",
  );

  return Object.fromEntries(entries);
}

function normalizeRoots(roots: readonly string[]): string[] {
  return roots
    .filter((root) => root.length > 0 && !root.includes("\0"))
    .map((root) => resolveFrom("/", root));
}

function isWithinRoots(absPath: string, roots: readonly string[]): boolean {
  return roots.some(
    (root) =>
      absPath === root || (root === "/" ? absPath.startsWith("/") : absPath.startsWith(`${root}/`)),
  );
}

async function resolveLexicalAndSymlinks(
  fs: Readonly<AsyncCapability<"fs">>,
  candidatePath: string,
  depth = 0,
): Promise<string> {
  if (depth > MAX_SYMLINK_HOPS) throw providerError("ELOOP", "realpath", { path: candidatePath });
  const normalized = resolveFrom("/", candidatePath);
  const parts = segmentsOf(normalized);

  const walkSegment = async (idx: number, current: string): Promise<string> => {
    if (idx >= parts.length) return normalized;
    const part = parts[idx];
    if (part === undefined) return normalized;
    const next = current === "/" ? `/${part}` : `${current}/${part}`;
    try {
      const stat = await fs.stat({ path: next, follow: false });
      if (stat.type === "symlink") {
        const linkTarget = await fs.readlink({ path: next });
        const parent = next.slice(0, next.lastIndexOf("/")) || "/";
        const remainder = idx < parts.length - 1 ? `/${parts.slice(idx + 1).join("/")}` : "";

        return await resolveLexicalAndSymlinks(
          fs,
          `${resolveFrom(parent, linkTarget)}${remainder}`,
          depth + 1,
        );
      }

      return await walkSegment(idx + 1, next);
    } catch (error) {
      if (isProviderError(error) && error.data.code === "ENOENT") {
        const rest = parts.slice(idx + 1).join("/");

        return rest === "" ? next : resolveFrom(next, rest);
      }
      throw error;
    }
  };

  return walkSegment(0, "/");
}

async function resolveAuthorizedPath(
  fs: Readonly<AsyncCapability<"fs">>,
  rawPath: string,
  roots: readonly string[],
  defaultBase: string | undefined,
): Promise<string> {
  if (rawPath === "" || rawPath.includes("\0")) {
    throw providerError("EACCES", "preview-path", { path: rawPath });
  }
  const base = defaultBase ?? "/";
  const lexical = rawPath.startsWith("/") ? resolveFrom("/", rawPath) : resolveFrom(base, rawPath);
  if (!isWithinRoots(lexical, roots)) {
    throw providerError("EACCES", "preview-path", { path: rawPath });
  }
  const resolved = await resolveLexicalAndSymlinks(fs, lexical);
  if (!isWithinRoots(resolved, roots)) {
    throw providerError("EACCES", "preview-path", { path: rawPath });
  }

  return resolved;
}

function isPreviewOperation(op: string): op is PreviewOperation {
  return (
    op === "fs.readFile" ||
    op === "fs.readdir" ||
    op === "fs.stat" ||
    op === "fs.writeFile" ||
    op === "exec.run" ||
    op === "vm.fetch" ||
    op === "tools.register" ||
    op === "tools.unregister"
  );
}

/**
 * Binds the host end of a `MessageChannel` port to a fail-closed policy broker, enforcing allowlisted operations, scoped paths, command allowlists, egress redaction, and instant `revoke()`.
 */
export function createPolicyBroker(options: Readonly<PolicyBrokerOptions>): PolicyBroker {
  const { port, policy, fs, exec, guestFetch, webMcp } = options;
  const redactor = createEgressRedactor(policy.redaction);
  const readRoots = normalizeRoots(policy.allowedRoots);
  const writeRoots = normalizeRoots(policy.allowWriteRoots ?? []);
  const allowedCommands = new Set(policy.allowedCommands ?? []);
  const allowedHosts = new Set(
    (policy.allowedGuestHosts ?? [...DEFAULT_ALLOWED_GUEST_HOSTS]).map((h) => h.toLowerCase()),
  );
  const toolTimeoutMs = policy.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  let revoked = false;
  let nextToolCallId = 1;
  const pendingToolCalls = new Map<
    string,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const emitAudit = (event: BrokerAuditEvent): void => {
    policy.onAudit?.(event);
  };

  const reply = (id: string, ok: boolean, body: unknown): void => {
    if (revoked) return;
    if (ok) {
      port.postMessage({ kind: "response", id, ok: true, result: redactor.redactValue(body) });
    } else {
      const message = body instanceof Error ? body.message : String(body);
      port.postMessage({ kind: "response", id, ok: false, error: redactor.redactText(message) });
    }
  };

  const invokeClientTool = async (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<unknown> => {
    if (revoked) throw new Error("Preview sandbox port has been revoked");
    const callId = (nextToolCallId++).toString(BASE_HOST_RADIX);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingToolCalls.delete(callId);
        reject(new Error(`Preview tool '${name}' timed out`));
      }, toolTimeoutMs);
      pendingToolCalls.set(callId, { resolve, reject, timer });
      port.postMessage({ kind: "invoke-tool", id: callId, name, args });
    });
  };

  const handleRequest = async (
    op: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly result: unknown; readonly target?: string }> => {
    if (!isPreviewOperation(op) || !policy.allowedOperations.has(op)) {
      throw providerError("EACCES", `operation '${op}' is not allowed`);
    }

    switch (op) {
      case "fs.readFile": {
        if (fs === undefined) throw providerError("ENOSYS", "fs.readFile");
        const rawPath = readOptionalString(payload, "path") ?? "";
        const scoped = await resolveAuthorizedPath(fs, rawPath, readRoots, readRoots[0]);
        const bytes = await fs.readFile({ path: scoped });

        return { result: DECODER.decode(redactor.redactBytes(bytes)), target: scoped };
      }

      case "fs.readdir": {
        if (fs === undefined) throw providerError("ENOSYS", "fs.readdir");
        const rawPath = readOptionalString(payload, "path") ?? "";
        const scoped = await resolveAuthorizedPath(fs, rawPath, readRoots, readRoots[0]);
        const entries = await fs.readdir({ path: scoped });

        return { result: entries, target: scoped };
      }

      case "fs.stat": {
        if (fs === undefined) throw providerError("ENOSYS", "fs.stat");
        const rawPath = readOptionalString(payload, "path") ?? "";
        const scoped = await resolveAuthorizedPath(fs, rawPath, readRoots, readRoots[0]);
        const st = await fs.stat({ path: scoped, follow: true });

        return { result: st, target: scoped };
      }

      case "fs.writeFile": {
        if (fs === undefined) throw providerError("ENOSYS", "fs.writeFile");
        if (writeRoots.length === 0) throw providerError("EACCES", "write access disabled");
        const rawPath = readOptionalString(payload, "path") ?? "";
        const content = readOptionalString(payload, "content") ?? "";
        const scoped = await resolveAuthorizedPath(fs, rawPath, writeRoots, writeRoots[0]);
        await fs.writeFile({ path: scoped, data: ENCODER.encode(content), flag: "w" });

        return { result: { written: content.length }, target: scoped };
      }

      case "exec.run": {
        if (exec === undefined || fs === undefined) throw providerError("ENOSYS", "exec.run");
        const file = readOptionalString(payload, "file") ?? "";
        const baseName = file.includes("/") ? file.slice(file.lastIndexOf("/") + 1) : file;
        if (
          file === "" ||
          file.includes("\0") ||
          (!allowedCommands.has(file) && !allowedCommands.has(baseName))
        ) {
          throw providerError("EACCES", `command '${file}' is not allowlisted`);
        }
        const args = readOptionalStringArray(payload, "args") ?? [];
        const rawCwd = readOptionalString(payload, "cwd") ?? readRoots[0] ?? "";
        const cwd = await resolveAuthorizedPath(fs, rawCwd, readRoots, readRoots[0]);
        const outcome = await exec.run({
          command: { kind: "program", file, args },
          cwd,
          env: {},
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });

        return {
          target: file,
          result: {
            status: outcome.status,
            stdout: DECODER.decode(redactor.redactBytes(outcome.stdout)),
            stderr: DECODER.decode(redactor.redactBytes(outcome.stderr)),
          },
        };
      }

      case "vm.fetch": {
        if (guestFetch === undefined) throw providerError("ENOSYS", "vm.fetch");
        const rawUrl = readOptionalString(payload, "url") ?? "";
        const parsed = new URL(rawUrl, "http://guest.local");
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw providerError("EACCES", `unsupported scheme '${parsed.protocol}'`);
        }
        if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
          throw providerError("EACCES", `outbound host '${parsed.hostname}' blocked`);
        }
        const rawInit = isPlainRecord(payload["init"]) ? payload["init"] : {};
        const method = readOptionalString(rawInit, "method") ?? "GET";
        const body = readOptionalString(rawInit, "body");
        const headers = readStringRecord(rawInit, "headers");
        const res = await guestFetch({
          url: parsed.toString(),
          method,
          headers,
          ...(body === undefined ? {} : { body }),
        });

        return { target: parsed.toString(), result: res };
      }

      case "tools.register": {
        if (webMcp === undefined) throw providerError("ENOSYS", "tools.register");
        const name = readOptionalString(payload, "name") ?? "";
        if (name === "") throw providerError("EINVAL", "missing tool name");
        const description = readOptionalString(payload, "description") ?? "";
        const inputSchema = isPlainRecord(payload["inputSchema"])
          ? payload["inputSchema"]
          : undefined;
        const annotations = isPlainRecord(payload["annotations"])
          ? {
              ...(typeof payload["annotations"]["readOnlyHint"] === "boolean"
                ? { readOnlyHint: payload["annotations"]["readOnlyHint"] }
                : {}),
            }
          : undefined;
        const def: PreviewToolDefinition = {
          name,
          description,
          ...(inputSchema === undefined ? {} : { inputSchema }),
          ...(annotations === undefined ? {} : { annotations }),
        };
        await webMcp.register(def, async (args) => invokeClientTool(name, args));

        return { result: { registered: name }, target: name };
      }

      case "tools.unregister": {
        if (webMcp === undefined) throw providerError("ENOSYS", "tools.unregister");
        const name = readOptionalString(payload, "name") ?? "";
        await webMcp.unregister(name);

        return { result: { unregistered: name }, target: name };
      }
      default:
        throw providerError("EACCES", `operation '${String(op)}' is not allowed`);
    }
  };

  port.onmessage = (event: MessageEvent<unknown>) => {
    if (revoked) return;
    const msg = event.data;
    if (!isPlainRecord(msg)) return;
    const kind = readOptionalString(msg, "kind");
    const id = readOptionalString(msg, "id");
    if (id === undefined) return;

    if (kind === "tool-result") {
      const waiter = pendingToolCalls.get(id);
      if (waiter === undefined) return;
      pendingToolCalls.delete(id);
      clearTimeout(waiter.timer);
      if (msg["ok"] === true) {
        waiter.resolve(redactor.redactValue(msg["result"]));
      } else {
        waiter.reject(
          new Error(redactor.redactText(readOptionalString(msg, "error") ?? "tool error")),
        );
      }

      return;
    }

    if (kind !== "request") return;
    const op = readOptionalString(msg, "op") ?? "";
    const payload = isPlainRecord(msg["payload"]) ? msg["payload"] : {};

    void handleRequest(op, payload).then(
      ({ result, target }) => {
        emitAudit({
          op,
          allowed: true,
          ...(target === undefined ? {} : { target }),
        });
        reply(id, true, result);
      },
      (error: unknown) => {
        const reason = redactor.redactText(error instanceof Error ? error.message : String(error));
        const target = readOptionalString(payload, "path") ?? readOptionalString(payload, "file");
        emitAudit({
          op,
          allowed: false,
          reason,
          ...(target === undefined ? {} : { target }),
        });
        reply(id, false, reason);
      },
    );
  };

  if (typeof port.start === "function") {
    port.start();
  }

  return {
    isRevoked: () => revoked,
    revoke: () => {
      if (revoked) return;
      revoked = true;
      port.onmessage = null;
      port.close();
      for (const [id, waiter] of pendingToolCalls.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Preview sandbox port has been revoked"));
        pendingToolCalls.delete(id);
      }
      if (webMcp !== undefined) {
        void webMcp.clear();
      }
    },
  };
}
