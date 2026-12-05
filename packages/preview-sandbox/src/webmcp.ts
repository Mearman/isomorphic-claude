/**
 * WebMCP (`navigator.modelContext` / `document.modelContext`) adapter with a local fallback registry so preview mini-apps surface typed tools safely back to the host.
 */

/** WebMCP-compatible tool metadata surfaced by a sandboxed mini-app. */
export interface PreviewToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations?: Readonly<{ readOnlyHint?: boolean }>;
}

/** Registered tool entry tracked by {@link WebMcpRegistry} and callable via {@link invoke}. */
export interface RegisteredPreviewTool extends PreviewToolDefinition {
  readonly invoke: (args?: Readonly<Record<string, unknown>>) => Promise<unknown>;
}

/** Browser `navigator.modelContext` / `document.modelContext` shape. */
export interface NativeModelContext {
  readonly registerTool?: (
    tool: Readonly<
      PreviewToolDefinition & { execute: (args: Record<string, unknown>) => Promise<unknown> }
    >,
  ) => void | Promise<void>;
  readonly unregisterTool?: (name: string) => void | Promise<void>;
}

/** Host registry managing preview tools natively in WebMCP when available and in a local fallback map always. */
export interface WebMcpRegistry {
  readonly usingNativeContext: boolean;
  readonly register: (
    tool: Readonly<PreviewToolDefinition>,
    invoker: (args: Readonly<Record<string, unknown>>) => Promise<unknown>,
  ) => Promise<void>;
  readonly unregister: (name: string) => Promise<void>;
  readonly list: () => readonly RegisteredPreviewTool[];
  readonly get: (name: string) => RegisteredPreviewTool | undefined;
  readonly invoke: (name: string, args?: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly clear: () => Promise<void>;
}

/** Options configuring {@link createWebMcpRegistry}. */
export interface WebMcpRegistryOptions {
  readonly navigatorContext?: NativeModelContext;
  readonly documentContext?: NativeModelContext;
  readonly prefix?: string;
}

function isNativeModelContext(raw: unknown): raw is NativeModelContext {
  if (typeof raw !== "object" || raw === null || !("registerTool" in raw)) return false;

  return typeof raw.registerTool === "function";
}

function readModelContextProp(holder: object): NativeModelContext | undefined {
  if (!("modelContext" in holder)) return undefined;
  const mc: unknown = holder.modelContext;

  return isNativeModelContext(mc) ? mc : undefined;
}

function resolveNativeContext(
  options: Readonly<WebMcpRegistryOptions>,
): NativeModelContext | undefined {
  if (options.navigatorContext?.registerTool !== undefined) return options.navigatorContext;
  if (options.documentContext?.registerTool !== undefined) return options.documentContext;

  if (typeof globalThis.navigator === "object") {
    const navMc = readModelContextProp(globalThis.navigator);
    if (navMc !== undefined) return navMc;
  }

  if (typeof globalThis.document === "object") {
    const docMc = readModelContextProp(globalThis.document);
    if (docMc !== undefined) return docMc;
  }

  return undefined;
}

/** Creates a {@link WebMcpRegistry} targeting `navigator.modelContext` / `document.modelContext` when present plus a deterministic local registry. */
export function createWebMcpRegistry(
  options: Readonly<WebMcpRegistryOptions> = {},
): WebMcpRegistry {
  const native = resolveNativeContext(options);
  const tools = new Map<string, RegisteredPreviewTool>();
  const prefix = options.prefix ?? "";

  const effectiveName = (name: string): string => (prefix === "" ? name : `${prefix}${name}`);

  const unregister = async (name: string): Promise<void> => {
    const key = effectiveName(name);
    tools.delete(key);
    if (native?.unregisterTool !== undefined) {
      await native.unregisterTool(key);
    }
  };

  const register = async (
    tool: Readonly<PreviewToolDefinition>,
    invoker: (args: Readonly<Record<string, unknown>>) => Promise<unknown>,
  ): Promise<void> => {
    const key = effectiveName(tool.name);
    if (tools.has(key)) {
      await unregister(tool.name);
    }
    const registered: RegisteredPreviewTool = {
      name: key,
      description: tool.description,
      ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
      ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
      invoke: async (args = {}) => invoker(args),
    };
    tools.set(key, registered);

    if (native?.registerTool !== undefined) {
      await native.registerTool({
        name: key,
        description: tool.description,
        ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
        ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
        execute: async (args) => invoker(args),
      });
    }
  };

  const clear = async (): Promise<void> => {
    const names = [...tools.keys()];
    tools.clear();
    if (native?.unregisterTool !== undefined) {
      await Promise.all(names.map(async (name) => native.unregisterTool?.(name)));
    }
  };

  return {
    usingNativeContext: native !== undefined,
    register,
    unregister,
    list: () => [...tools.values()],
    get: (name) => tools.get(effectiveName(name)) ?? tools.get(name),
    invoke: async (name, args = {}) => {
      const entry = tools.get(effectiveName(name)) ?? tools.get(name);
      if (entry === undefined) throw new Error(`Preview tool not registered: ${name}`);

      return entry.invoke(args);
    },
    clear,
  };
}
