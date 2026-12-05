/**
 * Dedicated Worker / `MessagePort` endpoint serving an OPFS session provider using synchronous `SyncAccessHandle` I/O when running inside a worker context.
 */
import { dispatch } from "providers-contract/protocol.ts";
import { providerError } from "providers-contract/errors.ts";
import type { OpfsAccessMode, OpfsAccessPreference, OpfsEnvironment } from "./opfs-backend.ts";
import { openSession, type OpfsHostOverrides, type OpfsProvider } from "./session.ts";

/** Port abstraction matching Web `MessagePort`, `DedicatedWorkerGlobalScope`, and Node `MessagePort`. */
export interface OpfsRpcPort {
  postMessage: (message: unknown) => void;
  addEventListener: (
    type: "message",
    listener: (event: Readonly<{ data?: unknown }>) => void,
  ) => void;
  removeEventListener: (
    type: "message",
    listener: (event: Readonly<{ data?: unknown }>) => void,
  ) => void;
  start?: () => void;
}

/** Requests accepted by {@link attachOpfsWorkerPort} alongside contract RPC messages. */
export type OpfsWorkerControlMessage =
  | Readonly<{
      type: "opfs:open";
      session: string;
      host?: OpfsHostOverrides;
      preference?: OpfsAccessPreference;
    }>
  | Readonly<{ type: "opfs:close" }>;

/** Notifications posted back to the client by {@link attachOpfsWorkerPort}. */
export type OpfsWorkerEventMessage =
  | Readonly<{ type: "opfs:ready"; id: string; accessMode: OpfsAccessMode }>
  | Readonly<{ type: "opfs:error"; error: string }>
  | Readonly<{ type: "opfs:change"; paths: readonly string[] }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPreference(value: unknown): value is OpfsAccessPreference {
  return value === "auto" || value === "sync-access" || value === "async";
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }

  return out;
}

function parseHostOverrides(value: unknown): OpfsHostOverrides | undefined {
  if (!isRecord(value)) return undefined;
  const env = parseStringRecord(value["env"]);

  return {
    ...(typeof value["platform"] === "string" ? { platform: value["platform"] } : {}),
    ...(typeof value["arch"] === "string" ? { arch: value["arch"] } : {}),
    ...(typeof value["release"] === "string" ? { release: value["release"] } : {}),
    ...(typeof value["hostname"] === "string" ? { hostname: value["hostname"] } : {}),
    ...(typeof value["homedir"] === "string" ? { homedir: value["homedir"] } : {}),
    ...(typeof value["tmpdir"] === "string" ? { tmpdir: value["tmpdir"] } : {}),
    ...(typeof value["username"] === "string" ? { username: value["username"] } : {}),
    ...(typeof value["uid"] === "number" ? { uid: value["uid"] } : {}),
    ...(typeof value["gid"] === "number" ? { gid: value["gid"] } : {}),
    ...(typeof value["shell"] === "string" ? { shell: value["shell"] } : {}),
    ...(typeof value["cpuCount"] === "number" ? { cpuCount: value["cpuCount"] } : {}),
    ...(typeof value["totalMemory"] === "number" ? { totalMemory: value["totalMemory"] } : {}),
    ...(typeof value["freeMemory"] === "number" ? { freeMemory: value["freeMemory"] } : {}),
    ...(typeof value["cwd"] === "string" ? { cwd: value["cwd"] } : {}),
    ...(env === undefined ? {} : { env }),
  };
}

/** Attaches an OPFS session worker protocol handler to `port`, returning a cleanup handle. */
export function attachOpfsWorkerPort(
  port: Readonly<OpfsRpcPort>,
  options: Readonly<{ environment?: OpfsEnvironment }> = {},
): () => void {
  let provider: OpfsProvider | undefined;
  let unsubscribeChanges: (() => void) | undefined;
  let opening: Promise<void> | undefined;

  const closeCurrent = (): void => {
    unsubscribeChanges?.();
    unsubscribeChanges = undefined;
    provider?.close();
    provider = undefined;
  };

  const onMessage = (event: Readonly<{ data?: unknown }>): void => {
    const payload = event.data;
    if (!isRecord(payload)) return;

    if (payload["type"] === "opfs:open" && typeof payload["session"] === "string") {
      const session = payload["session"];
      const preference = isPreference(payload["preference"]) ? payload["preference"] : undefined;
      const host = parseHostOverrides(payload["host"]);
      void (async () => {
        closeCurrent();
        const openTask = openSession(session, {
          ...(host === undefined ? {} : { host }),
          ...(preference === undefined ? {} : { preference }),
          ...(options.environment === undefined ? {} : { environment: options.environment }),
        });
        opening = openTask.then(
          (opened) => {
            provider = opened;
            unsubscribeChanges = opened.fs.onChange((change) => {
              port.postMessage({
                type: "opfs:change",
                paths: change.paths,
              } satisfies OpfsWorkerEventMessage);
            });
            port.postMessage({
              type: "opfs:ready",
              id: opened.id,
              accessMode: opened.fs.accessMode(),
            } satisfies OpfsWorkerEventMessage);
          },
          (error: unknown) => {
            port.postMessage({
              type: "opfs:error",
              error: error instanceof Error ? error.message : String(error),
            } satisfies OpfsWorkerEventMessage);
          },
        );
        await opening;
      })();

      return;
    }

    if (payload["type"] === "opfs:close") {
      closeCurrent();

      return;
    }

    void (async () => {
      if (opening !== undefined) await opening;
      if (provider === undefined) {
        const id = typeof payload["id"] === "number" ? payload["id"] : 0;
        port.postMessage({
          v: 1,
          id,
          ok: false,
          error: providerError("EIO", "worker").data,
        });

        return;
      }
      const response = await dispatch(provider, payload);
      port.postMessage(response);
    })();
  };

  port.addEventListener("message", onMessage);
  port.start?.();

  return () => {
    port.removeEventListener("message", onMessage);
    closeCurrent();
  };
}
