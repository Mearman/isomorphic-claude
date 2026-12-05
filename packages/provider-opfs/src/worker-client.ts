/**
 * Client proxy speaking the contract RPC over a `MessagePort` attached via `worker.ts`.
 */
import { providerError } from "providers-contract/errors.ts";
import { capabilities, type CapabilityName } from "providers-contract/operations.ts";
import { encodeRequest, resultOf } from "providers-contract/protocol.ts";
import type { AsyncCapability } from "providers-contract/provider.ts";
import type { OpfsAccessMode, OpfsAccessPreference } from "./opfs-backend.ts";
import type { OpfsFsChange, OpfsFileSystem } from "./opfs-fs.ts";
import type { OpfsHostOverrides, OpfsProvider } from "./session.ts";
import type { OpfsRpcPort, OpfsWorkerControlMessage } from "./worker.ts";

/** Options for opening an {@link OpfsProvider} backed by an OPFS worker port. */
export interface ConnectOpfsWorkerOptions {
  readonly session: string;
  readonly host?: OpfsHostOverrides;
  readonly preference?: OpfsAccessPreference;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/** Connects to a worker endpoint on `port`, opening `options.session` inside the worker. */
export async function connectOpfsWorker(
  port: Readonly<OpfsRpcPort>,
  options: Readonly<ConnectOpfsWorkerOptions>,
): Promise<OpfsProvider> {
  let nextId = 1;
  let mode: OpfsAccessMode = "async";
  const pending = new Map<
    number,
    Readonly<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }>
  >();
  const changeListeners = new Set<(change: OpfsFsChange) => void>();

  let resolveReady: (value: Readonly<{ id: string; accessMode: OpfsAccessMode }>) => void;
  let rejectReady: (error: unknown) => void;
  const ready = new Promise<Readonly<{ id: string; accessMode: OpfsAccessMode }>>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

  const onMessage = (event: Readonly<{ data?: unknown }>): void => {
    const payload = event.data;
    if (!isRecord(payload)) return;

    if (
      payload["type"] === "opfs:ready" &&
      typeof payload["id"] === "string" &&
      (payload["accessMode"] === "sync-access" || payload["accessMode"] === "async")
    ) {
      mode = payload["accessMode"];
      resolveReady({ id: payload["id"], accessMode: payload["accessMode"] });

      return;
    }

    if (payload["type"] === "opfs:error" && typeof payload["error"] === "string") {
      rejectReady(new Error(payload["error"]));

      return;
    }

    if (payload["type"] === "opfs:change" && isStringArray(payload["paths"])) {
      for (const listener of changeListeners) {
        listener({ paths: payload["paths"] });
      }

      return;
    }

    try {
      const outcome = resultOf(payload);
      const waiter = pending.get(outcome.id);
      if (waiter !== undefined) {
        pending.delete(outcome.id);
        waiter.resolve(outcome.result);
      }
    } catch (error) {
      const id = typeof payload["id"] === "number" ? payload["id"] : undefined;
      if (id !== undefined) {
        const waiter = pending.get(id);
        if (waiter !== undefined) {
          pending.delete(id);
          waiter.reject(error);
        }
      }
    }
  };

  port.addEventListener("message", onMessage);
  port.start?.();

  const invoke = async (cap: CapabilityName, op: string, args: unknown): Promise<unknown> => {
    const id = nextId++;

    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      port.postMessage(encodeRequest(id, cap, op, args));
    });
  };

  const buildCapability = <C extends CapabilityName>(cap: C): AsyncCapability<C> => {
    const table = Object.fromEntries(
      Object.keys(capabilities[cap]).map((op) => [
        op,
        async (args: unknown) => invoke(cap, op, args),
      ]),
    );
    if (!isCapabilityOf(table, cap)) throw providerError("EIO", cap);

    return table;
  };

  const openMsg: OpfsWorkerControlMessage = {
    type: "opfs:open",
    session: options.session,
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.preference === undefined ? {} : { preference: options.preference }),
  };
  port.postMessage(openMsg);
  const opened = await ready;

  const baseFs = buildCapability("fs");
  const fs: OpfsFileSystem = {
    ...baseFs,
    onChange: (listener) => {
      changeListeners.add(listener);

      return () => {
        changeListeners.delete(listener);
      };
    },
    accessMode: () => mode,
    closeChannel: () => {
      port.postMessage({ type: "opfs:close" } satisfies OpfsWorkerControlMessage);
      port.removeEventListener("message", onMessage);
      for (const waiter of pending.values()) {
        waiter.reject(providerError("EIO", "close"));
      }
      pending.clear();
    },
  };

  return {
    id: opened.id,
    fs,
    exec: buildCapability("exec"),
    process: buildCapability("process"),
    net: buildCapability("net"),
    close: () => {
      fs.closeChannel();
    },
  };
}

function isCapabilityOf<C extends CapabilityName>(
  table: Readonly<Record<string, unknown>>,
  cap: C,
): table is AsyncCapability<C> {
  return Object.keys(capabilities[cap]).every((name) => typeof table[name] === "function");
}
