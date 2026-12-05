/**
 * Rewrites embedded Bun ESM chunks on demand using `es-module-lexer` so modern multi-chunk Claude Code binaries load directly as native browser ES modules via the Service Worker without running `esbuild-wasm` linking.
 */
import { init, parse, type ImportSpecifier } from "es-module-lexer";
import { BINARY_ASSET_PATTERN, TEXT_ASSET_PATTERN, toBase64 } from "../build/embedded-assets.ts";
import { classifyOffsetsInFunctions } from "./js-nesting.ts";
import { KNOWN_SHIM_EXPORTS } from "./shim-exports.ts";

const BUNFS_PREFIX = "/$bunfs/";
const LEADING_SLASH = 1;
const IMPORT_META_DYNAMIC = -2;
const STATIC_IMPORT = -1;

/** Extensions Bun's internal resolver probes when linking relative or `/$bunfs/` imports. */
export const BUNFS_EXTENSIONS = ["", ".js", ".mjs", ".json", "/index.js"] as const;

/** Valid unquoted JavaScript identifier pattern for generated named exports. */
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/u;

/** Reserved keywords that cannot appear in `export const <name> = ...`. */
const RESERVED_WORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

let lexerReady: Promise<void> | undefined;

/** Ensures `es-module-lexer`'s inline WebAssembly parser is initialised. */
export async function initChunkLexer(): Promise<void> {
  lexerReady ??= init;
  await lexerReady;
}

/** Whether `name` is a valid export identifier name (and not a reserved word or `default`). */
export function isValidExportName(name: string): boolean {
  return name !== "default" && IDENTIFIER_PATTERN.test(name) && !RESERVED_WORDS.has(name);
}

/** The directory part of a POSIX virtual path. */
function posixDirname(filePath: string): string {
  const cut = filePath.lastIndexOf("/");

  return cut <= 0 ? "/" : filePath.slice(0, cut);
}

/** Joins `base` and `specifier` cleanly in POSIX style. */
function resolvePosix(base: string, specifier: string): string {
  const parts: string[] = [];
  const raw = specifier.startsWith("/") ? specifier : `${base}/${specifier}`;
  for (const segment of raw.split("/")) {
    if (segment === "..") {
      parts.pop();
    } else if (segment !== "." && segment !== "") {
      parts.push(segment);
    }
  }

  return `/${parts.join("/")}`;
}

/** Looks up `candidate` in `knownModules`, trying Bun's implicit extensions. */
export function resolveBunfsPath(
  modulePath: string,
  specifier: string,
  knownModules: ReadonlySet<string>,
): string | undefined {
  const basePath = specifier.startsWith(BUNFS_PREFIX)
    ? resolvePosix("/", specifier)
    : resolvePosix(posixDirname(modulePath), specifier);
  for (const extension of BUNFS_EXTENSIONS) {
    const candidate = `${basePath}${extension}`;
    if (knownModules.has(candidate)) return candidate;
  }

  return undefined;
}

/** Converts `/$bunfs/root/foo.js` into `root/foo.js` for URL assembly. */
export function bunfsSubpath(bunfsPath: string): string {
  return bunfsPath.startsWith(BUNFS_PREFIX)
    ? bunfsPath.slice(BUNFS_PREFIX.length)
    : bunfsPath.slice(LEADING_SLASH);
}

/** Extracts imported identifier names from an ESM `{ ... }` clause preceding `from`. */
function extractNamedImports(clausePrefix: string): string[] {
  const open = clausePrefix.indexOf("{");
  const close = clausePrefix.lastIndexOf("}");
  if (open === -1 || close <= open) return [];
  const inner = clausePrefix.slice(open + LEADING_SLASH, close).replace(/\/\*[\s\S]*?\*\//gu, "");
  const names: string[] = [];
  for (const entry of inner.split(",")) {
    const cleaned = entry.trim().replace(/^type\s+/u, "");
    if (cleaned === "") continue;
    const rawName = cleaned.split(/\s+as\s+/u)[0]?.trim() ?? "";
    const unquoted = rawName.replace(/^["']|["']$/gu, "");
    if (isValidExportName(unquoted)) names.push(unquoted);
  }

  return names;
}

/** Computes the Service Worker URL for a bare specifier (`fs`, `node:net`, `ws`, `bun:jsc`, ...). */
function shimModuleUrl(specifier: string, shimPrefix: string, clausePrefix: string): string {
  const normalized = specifier.replace(/^node:/u, "");
  const baseUrl = `${shimPrefix}/${encodeURIComponent(specifier)}.js`;
  const known = KNOWN_SHIM_EXPORTS[normalized];
  if (known === undefined) {
    const requested = [...new Set(extractNamedImports(clausePrefix))].sort();

    return requested.length === 0
      ? baseUrl
      : `${baseUrl}?e=${encodeURIComponent(requested.join(","))}`;
  }
  const knownSet = new Set(known);
  const extras = [...new Set(extractNamedImports(clausePrefix))]
    .filter((name) => !knownSet.has(name))
    .sort();

  return extras.length === 0 ? baseUrl : `${baseUrl}?e=${encodeURIComponent(extras.join(","))}`;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Options for {@link createCycleSafeHoistDecider}. */
export interface CycleSafeHoistOptions {
  /** Reads the UTF-8 source of an embedded ESM chunk by virtual `/$bunfs/...` path, or returns undefined for non-ESM modules. */
  readonly readSource: (modulePath: string) => string | undefined;
  /** All embedded paths in the executable. */
  readonly knownModules: ReadonlySet<string>;
}

/**
 * Builds an incremental cycle detector across static `import`/`export ... from` edges and previously hoisted `import.meta.require` edges so lazy requires never create a circular ESM evaluation graph while synchronous top-level requires still hoist.
 */
export function createCycleSafeHoistDecider({
  readSource,
  knownModules,
}: Readonly<CycleSafeHoistOptions>): (
  fromModule: string,
  targetModule: string,
  topLevel?: boolean,
) => boolean {
  const staticDepsCache = new Map<string, readonly string[]>();
  const hoistedEdges = new Map<string, Set<string>>();
  const deferredEdges = new Map<string, Set<string>>();

  const getStaticDeps = (modulePath: string): readonly string[] => {
    const cached = staticDepsCache.get(modulePath);
    if (cached !== undefined) return cached;
    const source = readSource(modulePath);
    if (source === undefined) {
      staticDepsCache.set(modulePath, []);

      return [];
    }
    const [imports] = parse(source);
    const deps: string[] = [];
    const seen = new Set<string>();
    for (const imp of imports) {
      if (imp.d !== STATIC_IMPORT || imp.n === undefined) continue;
      if (!imp.n.startsWith(BUNFS_PREFIX) && !imp.n.startsWith(".")) continue;
      const resolved = resolveBunfsPath(modulePath, imp.n, knownModules);
      if (resolved !== undefined && !seen.has(resolved)) {
        seen.add(resolved);
        deps.push(resolved);
      }
    }
    staticDepsCache.set(modulePath, deps);

    return deps;
  };

  const canReach = (start: string, target: string): boolean => {
    if (start === target) return true;
    const visited = new Set<string>([start]);
    const stack: string[] = [start];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) break;
      for (const next of getStaticDeps(current)) {
        if (next === target) return true;
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
      const extra = hoistedEdges.get(current);
      if (extra === undefined) continue;
      for (const next of extra) {
        if (next === target) return true;
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }

    return false;
  };

  const recordHoisted = (fromModule: string, targetModule: string): void => {
    let allowed = hoistedEdges.get(fromModule);
    if (allowed === undefined) {
      allowed = new Set<string>();
      hoistedEdges.set(fromModule, allowed);
    }
    allowed.add(targetModule);
  };

  return (fromModule: string, targetModule: string, topLevel = false): boolean => {
    if (topLevel) {
      deferredEdges.get(fromModule)?.delete(targetModule);
      recordHoisted(fromModule, targetModule);

      return true;
    }
    if (hoistedEdges.get(fromModule)?.has(targetModule) === true) return true;
    if (deferredEdges.get(fromModule)?.has(targetModule) === true) return false;
    if (canReach(targetModule, fromModule)) {
      let blocked = deferredEdges.get(fromModule);
      if (blocked === undefined) {
        blocked = new Set<string>();
        deferredEdges.set(fromModule, blocked);
      }
      blocked.add(targetModule);

      return false;
    }
    recordHoisted(fromModule, targetModule);

    return true;
  };
}

/** Parameters of {@link rewriteChunkModule}. */
export interface RewriteChunkOptions {
  /** Decoded JS source of one `/$bunfs/` ESM chunk. */
  readonly source: string;
  /** The chunk's virtual path (for example `/$bunfs/root/cli`). */
  readonly modulePath: string;
  /** URL prefix mapped to `/$bunfs/` (for example `/__bunfs__/<key>/`). */
  readonly basePrefix: string;
  /** URL prefix mapped to synthetic shim modules (for example `/__bunfs__/<key>/__shim__`). */
  readonly shimPrefix: string;
  /** All embedded paths in the executable. */
  readonly knownModules: ReadonlySet<string>;
  /** Paths of embedded modules with `format === "esm"`. */
  readonly knownEsmModules?: ReadonlySet<string>;
  /** Decides whether hoisting `resolvedPath` into a top-level static `import *` stays cycle-free. Defaults to always hoisting. */
  readonly shouldHoistRequire?: (resolvedPath: string, topLevel: boolean) => boolean;
}

/** Result of {@link rewriteChunkModule}. */
export interface RewrittenChunk {
  /** Valid browser ES module source with rewritten imports and `import.meta.*` expressions. */
  readonly code: string;
  /** Bare specifiers not backed by `KNOWN_SHIM_EXPORTS`. */
  readonly missing: readonly string[];
}

const META_DIRNAME = /^\.(?:dirname|dir)(?![\w$])/u;
const META_MAIN = /^\.main(?![\w$])/u;
const META_URL = /^\.url(?![\w$])/u;
const META_REQUIRE_PREFIX = /^\.require(?![\w$])/u;
const META_REQUIRE_CALL = /^\.require\s*\(\s*(["'])([^"']+)\1\s*\)/u;

/** Whether `resolvedPath` is an embedded ESM chunk suitable for hoisted `import * as ...` replacement. */
function isHoistableEsmTarget(resolvedPath: string, knownEsmModules: ReadonlySet<string>): boolean {
  return (
    knownEsmModules.has(resolvedPath) &&
    !TEXT_ASSET_PATTERN.test(resolvedPath) &&
    !BINARY_ASSET_PATTERN.test(resolvedPath) &&
    !resolvedPath.endsWith(".json")
  );
}

/** Computes a text edit for one `import.meta.*` occurrence. */
function metaExpressionEdit(
  context: Readonly<{
    source: string;
    imp: Readonly<ImportSpecifier>;
    modulePath: string;
    directory: string;
    knownModules: ReadonlySet<string>;
    knownEsmModules: ReadonlySet<string>;
    shouldHoistRequire: ((resolvedPath: string) => boolean) | undefined;
    allocateHoisted: (resolvedPath: string) => string;
    allocateDeferred: (resolvedPath: string) => string;
  }>,
): TextEdit | undefined {
  const {
    source,
    imp,
    modulePath,
    directory,
    knownModules,
    knownEsmModules,
    shouldHoistRequire,
    allocateHoisted,
    allocateDeferred,
  } = context;
  const tail = source.slice(imp.se);
  const dirMatch = META_DIRNAME.exec(tail);
  if (dirMatch !== null) {
    return { start: imp.ss, end: imp.se + dirMatch[0].length, text: JSON.stringify(directory) };
  }
  const mainMatch = META_MAIN.exec(tail);
  if (mainMatch !== null) {
    return { start: imp.ss, end: imp.se + mainMatch[0].length, text: "false" };
  }
  const urlMatch = META_URL.exec(tail);
  if (urlMatch !== null) {
    return {
      start: imp.ss,
      end: imp.se + urlMatch[0].length,
      text: JSON.stringify(`file://${modulePath}`),
    };
  }
  const reqPrefixMatch = META_REQUIRE_PREFIX.exec(tail);
  if (reqPrefixMatch === null) return undefined;

  const callMatch = META_REQUIRE_CALL.exec(tail);
  const specifier = callMatch?.[2];
  if (
    callMatch !== null &&
    specifier !== undefined &&
    (specifier.startsWith(BUNFS_PREFIX) || specifier.startsWith("."))
  ) {
    const resolved = resolveBunfsPath(modulePath, specifier, knownModules);
    if (resolved !== undefined && isHoistableEsmTarget(resolved, knownEsmModules)) {
      const text =
        shouldHoistRequire?.(resolved) === false
          ? allocateDeferred(resolved)
          : allocateHoisted(resolved);

      return {
        start: imp.ss,
        end: imp.se + callMatch[0].length,
        text,
      };
    }
  }

  return { start: imp.ss, end: imp.se + reqPrefixMatch[0].length, text: "require" };
}

/**
 * Precomputes hoist-vs-defer decisions for all hoistable `import.meta.require` targets in a chunk, evaluating synchronous top-level requirements before lazy-only targets.
 */
function buildHoistDecisions(
  context: Readonly<{
    source: string;
    imports: readonly ImportSpecifier[];
    modulePath: string;
    knownModules: ReadonlySet<string>;
    knownEsmModules: ReadonlySet<string>;
    shouldHoistRequire: ((resolvedPath: string, topLevel: boolean) => boolean) | undefined;
  }>,
): ReadonlyMap<string, boolean> {
  const { source, imports, modulePath, knownModules, knownEsmModules, shouldHoistRequire } =
    context;
  const decisions = new Map<string, boolean>();
  if (shouldHoistRequire === undefined) return decisions;

  const sites: { readonly resolvedPath: string; readonly offset: number }[] = [];
  for (const imp of imports) {
    if (imp.d !== IMPORT_META_DYNAMIC) continue;
    const tail = source.slice(imp.se);
    if (META_REQUIRE_PREFIX.exec(tail) === null) continue;
    const callMatch = META_REQUIRE_CALL.exec(tail);
    const specifier = callMatch?.[2];
    if (
      specifier === undefined ||
      (!specifier.startsWith(BUNFS_PREFIX) && !specifier.startsWith("."))
    ) {
      continue;
    }
    const resolved = resolveBunfsPath(modulePath, specifier, knownModules);
    if (resolved !== undefined && isHoistableEsmTarget(resolved, knownEsmModules)) {
      sites.push({ resolvedPath: resolved, offset: imp.ss });
    }
  }
  if (sites.length === 0) return decisions;

  const inFunction = classifyOffsetsInFunctions(
    source,
    sites.map((site) => site.offset),
  );
  const topLevelTargets = new Set<string>();
  const allTargets = new Set<string>();
  for (const site of sites) {
    allTargets.add(site.resolvedPath);
    if (inFunction.get(site.offset) !== true) {
      topLevelTargets.add(site.resolvedPath);
    }
  }
  for (const target of topLevelTargets) {
    decisions.set(target, shouldHoistRequire(target, true));
  }
  for (const target of allTargets) {
    if (!topLevelTargets.has(target)) {
      decisions.set(target, shouldHoistRequire(target, false));
    }
  }

  return decisions;
}

/**
 * Rewrites one Bun standalone ESM chunk into browser-loadable ESM using `es-module-lexer` spans.
 */
export function rewriteChunkModule(options: Readonly<RewriteChunkOptions>): RewrittenChunk {
  const { source, modulePath, basePrefix, shimPrefix, knownModules, shouldHoistRequire } = options;
  const knownEsmModules = options.knownEsmModules ?? knownModules;
  const [imports] = parse(source);
  const hoistDecisions = buildHoistDecisions({
    source,
    imports,
    modulePath,
    knownModules,
    knownEsmModules,
    shouldHoistRequire,
  });
  const edits: TextEdit[] = [];
  const hoistedByPath = new Map<string, string>();
  const hoistedLines: string[] = [];
  const deferredByPath = new Map<string, string>();
  const deferredLines: string[] = [];
  const missing = new Set<string>();
  const directory = posixDirname(modulePath);

  const allocateHoisted = (resolvedPath: string): string => {
    const existing = hoistedByPath.get(resolvedPath);
    if (existing !== undefined) return existing;
    const binding = `__bun_req_${String(hoistedByPath.size)}`;
    hoistedByPath.set(resolvedPath, binding);
    const targetUrl = `${basePrefix}${bunfsSubpath(resolvedPath)}`;
    hoistedLines.push(`import * as ${binding} from ${JSON.stringify(targetUrl)};`);

    return binding;
  };

  const allocateDeferred = (resolvedPath: string): string => {
    const existing = deferredByPath.get(resolvedPath);
    if (existing !== undefined) return existing;
    const expr = `globalThis.__BUN_REQUIRE(${JSON.stringify(resolvedPath)})`;
    deferredByPath.set(resolvedPath, expr);
    const targetUrl = `${basePrefix}${bunfsSubpath(resolvedPath)}`;
    deferredLines.push(
      `globalThis.__BUN_DEFER_REQUIRE?.(${JSON.stringify(resolvedPath)}, ${JSON.stringify(targetUrl)});`,
    );

    return expr;
  };

  for (const imp of imports) {
    if (imp.d === IMPORT_META_DYNAMIC) {
      const edit = metaExpressionEdit({
        source,
        imp,
        modulePath,
        directory,
        knownModules,
        knownEsmModules,
        shouldHoistRequire: (resolved) => hoistDecisions.get(resolved) ?? true,
        allocateHoisted,
        allocateDeferred,
      });
      if (edit !== undefined) edits.push(edit);
      continue;
    }

    if (imp.d !== STATIC_IMPORT && imp.d < 0) continue;

    if (imp.d >= 0) {
      edits.push(
        { start: imp.ss, end: imp.ss, text: "globalThis.__BUN_AFTER_IMPORT(" },
        { start: imp.se, end: imp.se, text: ")" },
      );
    }
    if (imp.n === undefined) continue;

    const specifier = imp.n;
    let rewritten: string;
    if (specifier.startsWith(BUNFS_PREFIX) || specifier.startsWith(".")) {
      const resolved = resolveBunfsPath(modulePath, specifier, knownModules);
      rewritten = resolved === undefined ? specifier : `${basePrefix}${bunfsSubpath(resolved)}`;
    } else {
      const normalized = specifier.replace(/^node:/u, "");
      if (!(normalized in KNOWN_SHIM_EXPORTS)) {
        missing.add(specifier);
      }
      rewritten = shimModuleUrl(
        specifier,
        shimPrefix,
        imp.d === STATIC_IMPORT ? source.slice(imp.ss, imp.s) : "",
      );
    }
    edits.push({
      start: imp.s,
      end: imp.e,
      text: imp.d === STATIC_IMPORT ? rewritten : JSON.stringify(rewritten),
    });
  }

  let output = source;
  if (edits.length > 0) {
    edits.sort((left, right) => right.start - left.start || right.end - left.end);
    const pieces: string[] = [];
    let cursor = source.length;
    for (const edit of edits) {
      if (edit.end > cursor) continue;
      pieces.push(source.slice(edit.end, cursor), edit.text);
      cursor = edit.start;
    }
    pieces.push(source.slice(0, cursor));
    output = pieces.reverse().join("");
  }

  const prefix = hoistedLines.length === 0 ? "" : `${hoistedLines.join("\n")}\n`;
  const suffix = deferredLines.length === 0 ? "" : `\n${deferredLines.join("\n")}\n`;

  return {
    code: `${prefix}${output}${suffix}`,
    missing: [...missing].sort(),
  };
}

/** Renders the synthetic ES module wrapper backing a bare specifier import (e.g. `node:fs` or `ws`). */
export function renderShimModule(
  specifier: string,
  requestedNames: readonly string[] = [],
): string {
  const normalized = specifier.replace(/^node:/u, "");
  const exportsList = [
    ...new Set([...(KNOWN_SHIM_EXPORTS[normalized] ?? []), ...requestedNames]),
  ].filter(isValidExportName);

  if (specifier.startsWith("bun:") && specifier !== "bun:jsc") {
    const decls = exportsList.map((name) => `export let ${name};`).join("\n");
    const prefix = decls === "" ? "" : `${decls}\n`;

    return `export default undefined;\n${prefix}throw new Error(${JSON.stringify(`bun module not available: ${specifier}`)});\n`;
  }

  const lines = [
    `const __m = globalThis.__BUN_LOAD_SHIM(${JSON.stringify(specifier)});`,
    "export default __m;",
    ...exportsList.map((name) => `export const ${name} = __m[${JSON.stringify(name)}];`),
  ];

  return `${lines.join("\n")}\n`;
}

/** Renders an embedded asset module (`.txt`, `.md`, `.json`, or binary `.zst`/`.node`/`.asset`) as ES module JS. */
export function renderAssetModule(modulePath: string, bytes: Uint8Array): string {
  if (TEXT_ASSET_PATTERN.test(modulePath)) {
    return `export default ${JSON.stringify(new TextDecoder().decode(bytes))};\n`;
  }
  if (BINARY_ASSET_PATTERN.test(modulePath)) {
    const encoded = toBase64(bytes);

    return [
      `const __raw = atob(${JSON.stringify(encoded)});`,
      "const __bytes = new Uint8Array(__raw.length);",
      "for (let i = 0; i < __raw.length; i += 1) __bytes[i] = __raw.charCodeAt(i);",
      "export default __bytes;",
      "",
    ].join("\n");
  }
  if (modulePath.endsWith(".json")) {
    return `export default ${new TextDecoder().decode(bytes)};\n`;
  }

  return new TextDecoder().decode(bytes);
}
