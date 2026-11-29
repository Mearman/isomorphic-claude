/**
 * Bun's `fetch` carried out by the provider's machine (its `net.fetch`), for a run whose machine makes connections of its own: the request leaves from that machine, with its resolver, its routes and its trust store, and with the options Bun's `fetch` takes beyond the standard ones (`tls`, `proxy`, `unix` and `decompress`) acting as they do in Bun, which a browser's `fetch` ignores. Like Bun's, it asks for a compressed reply unless the request names its own `accept-encoding`, decodes the reply unless `decompress` is false, and follows a redirect unless told not to.
 */
import type { TlsOptions } from "providers-contract/operations.ts";
import type { AsyncNet } from "providers-contract/provider.ts";

/** The `accept-encoding` Bun's `fetch` sends when the request names none: the encodings the machine decodes. */
export const DEFAULT_ACCEPT_ENCODING = "gzip, deflate, br";
/** The most redirects followed for one request, as the Fetch standard sets it. */
const MAX_REDIRECTS = 20;
const STATUS_SWITCHING_PROTOCOLS = 101;
const STATUS_EARLY_HINTS = 103;
const STATUS_NO_CONTENT = 204;
const STATUS_RESET_CONTENT = 205;
const STATUS_MOVED_PERMANENTLY = 301;
const STATUS_FOUND = 302;
const STATUS_SEE_OTHER = 303;
const STATUS_NOT_MODIFIED = 304;
const STATUS_TEMPORARY_REDIRECT = 307;
const STATUS_PERMANENT_REDIRECT = 308;
/** The statuses that redirect. */
const REDIRECTS: ReadonlySet<number> = new Set([
  STATUS_MOVED_PERMANENTLY,
  STATUS_FOUND,
  STATUS_SEE_OTHER,
  STATUS_TEMPORARY_REDIRECT,
  STATUS_PERMANENT_REDIRECT,
]);
/** The statuses whose response has no body. */
const NULL_BODY: ReadonlySet<number> = new Set([
  STATUS_SWITCHING_PROTOCOLS,
  STATUS_EARLY_HINTS,
  STATUS_NO_CONTENT,
  STATUS_RESET_CONTENT,
  STATUS_NOT_MODIFIED,
]);
/** The first pause between two reads of a response that has nothing new, and the longest. Each empty read doubles the pause up to the longest; a read that brings bytes starts again from the first. */
const FIRST_POLL_MS = 1;
const LONGEST_POLL_MS = 25;

/** A value of a TLS option as text: PEM given as a string, a `Buffer` or any byte view. */
function pemOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  if (ArrayBuffer.isView(value)) {
    return new TextDecoder().decode(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    );
  }

  return undefined;
}

/** The PEM texts of a CA option, which takes one value or a list. */
function pemsOf(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const values: readonly unknown[] = Array.isArray(value) ? value : [value];

  return values.flatMap((one) => {
    const pem = pemOf(one);

    return pem === undefined ? [] : [pem];
  });
}

/** The contract's TLS options for Bun's `tls` option, or undefined when it gives none the contract carries. */
export function tlsOptionsOf(value: unknown): TlsOptions | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const field = (name: string): unknown => Reflect.get(value, name);
  const ca = pemsOf(field("ca"));
  const cert = pemOf(field("cert"));
  const key = pemOf(field("key"));
  const passphrase = field("passphrase");
  const servername = field("servername");
  const rejectUnauthorized = field("rejectUnauthorized");
  const options: TlsOptions = {
    ...(ca === undefined ? {} : { ca }),
    ...(cert === undefined ? {} : { cert }),
    ...(key === undefined ? {} : { key }),
    ...(typeof passphrase === "string" ? { passphrase } : {}),
    ...(typeof servername === "string" ? { servername } : {}),
    ...(typeof rejectUnauthorized === "boolean" ? { rejectUnauthorized } : {}),
  };

  return Object.keys(options).length === 0 ? undefined : options;
}

/** The proxy address Bun's `proxy` option names: a URL, or an object with one in `url`. */
function proxyOf(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "object" && value !== null) {
    const url: unknown = Reflect.get(value, "url");
    if (typeof url === "string" && url !== "") return url;
  }

  return undefined;
}

/** The cause of a failed fetch: the machine's message with its code (`ECONNREFUSED`, a TLS code), as Node and Bun carry it. */
class FetchCause extends Error {
  readonly code: string;

  constructor(reason: Readonly<{ code: string; message: string }>) {
    super(reason.message);
    this.code = reason.code;
  }
}

/** A `TypeError` as a failed fetch gives one, with the machine's reason as its cause, so a caller that reads `cause.code` (`ECONNREFUSED`, a TLS code) finds it. */
function fetchFailure(reason: Readonly<{ code: string; message: string }>): TypeError {
  return new TypeError("fetch failed", { cause: new FetchCause(reason) });
}

/** Resolves after `ms`. */
async function pause(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** The abort reason of a signal, as `fetch` rejects with it. */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** One exchange the machine makes for a request that is already in the contract's form. */
interface Asked {
  readonly url: string;
  readonly method: string;
  readonly headers: [string, string][];
  readonly body: Uint8Array<ArrayBuffer> | undefined;
  readonly tls: TlsOptions | undefined;
  readonly proxy: string | undefined;
  readonly socketPath: string | undefined;
  readonly decompress: boolean;
  readonly signal: AbortSignal | undefined;
}

type Read = Awaited<ReturnType<AsyncNet["response"]>>;

/** Whether a read says the exchange has ended or failed. */
function over(read: Readonly<Read>): boolean {
  return read.error !== null || read.end;
}

/** The reading of one exchange on the machine: its cursor, the body bytes read and not yet handed on, and how it ended. */
class ExchangeReader {
  private readonly net: Readonly<AsyncNet>;

  private readonly id: string;

  private readonly signal: AbortSignal | undefined;

  private cursor = 0;

  private closed = false;

  private done = false;

  private failed: Read["error"] = null;

  private readonly pending: Uint8Array[] = [];

  constructor(net: Readonly<AsyncNet>, id: string, signal: AbortSignal | undefined) {
    this.net = net;
    this.id = id;
    this.signal = signal;
  }

  /** Closes the exchange on the machine once; a failure to close is of no use to anyone. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.net.close({ id: this.id }).catch(() => undefined);
  }

  /** Reads until `until` holds for a read, pausing between reads that do not satisfy it (the pause doubles up to the longest while reads bring nothing new); an abort closes the exchange and rejects. */
  async poll(
    until: (read: Readonly<Read>) => boolean,
    delay: number = FIRST_POLL_MS,
  ): Promise<Read> {
    if (this.signal?.aborted === true) {
      await this.close();
      throw abortReason(this.signal);
    }
    const read = await this.net.response({ id: this.id, cursor: this.cursor });
    this.cursor = read.cursor;
    if (until(read)) return read;
    await pause(delay);

    return this.poll(until, Math.min(delay * 2, LONGEST_POLL_MS));
  }

  /** Takes in what a read brought: its body bytes to hand on, and whether it ended or failed. */
  accept(read: Readonly<Read>): void {
    if (read.body.length > 0) this.pending.push(read.body);
    this.done = read.end;
    this.failed = read.error;
  }

  /** Hands the stream's controller the next bytes, reading for them when none are waiting, and closes or fails the stream when the exchange has ended or failed. */
  async pull(controller: Readonly<ReadableStreamDefaultController<Uint8Array>>): Promise<void> {
    const chunk = this.pending.shift();
    if (chunk !== undefined) {
      controller.enqueue(chunk);

      return;
    }
    if (this.failed !== null) {
      await this.close();
      controller.error(fetchFailure(this.failed));

      return;
    }
    if (this.done) {
      await this.close();
      controller.close();

      return;
    }
    this.accept(await this.poll((more) => more.body.length > 0 || over(more)));

    return this.pull(controller);
  }
}

/** Makes one exchange on the machine and resolves once its head has arrived, with a `Response` whose body streams the rest. */
async function exchange(net: Readonly<AsyncNet>, asked: Readonly<Asked>): Promise<Response> {
  const { signal } = asked;
  if (signal?.aborted === true) throw abortReason(signal);
  const { id } = await net.fetch({
    url: asked.url,
    method: asked.method,
    headers: asked.headers,
    ...(asked.body === undefined ? {} : { body: asked.body }),
    ...(asked.tls === undefined ? {} : { tls: asked.tls }),
    ...(asked.proxy === undefined ? {} : { proxy: asked.proxy }),
    ...(asked.socketPath === undefined ? {} : { socketPath: asked.socketPath }),
    decompress: asked.decompress,
  });
  const reader = new ExchangeReader(net, id, signal);
  const first = await reader.poll((read) => read.head !== null || over(read));
  const { head } = first;
  if (head === null) {
    await reader.close();
    throw fetchFailure(
      first.error ?? { code: "EIO", message: "the exchange ended without a response" },
    );
  }
  reader.accept(first);
  const body = NULL_BODY.has(head.status)
    ? null
    : new ReadableStream<Uint8Array>({
        pull: async (controller) => reader.pull(controller),
        cancel: async () => reader.close(),
      });
  if (body === null) await reader.close();
  const headers = new Headers();
  for (const [name, value] of head.headers) headers.append(name, value);
  const response = new Response(body, {
    status: head.status,
    statusText: head.statusText,
    headers,
  });
  Object.defineProperty(response, "url", { value: asked.url });

  return response;
}

/** The method, headers, body, signal and redirect mode of a `fetch` call, read from its arguments without a `Request`, whose headers a browser filters: a request may name its own `accept-encoding`, as it may in Bun. A string, buffer, form or stream body is read into bytes, with the `content-type` that body implies when the headers name none. */
async function requestOf(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): Promise<{
  url: string;
  method: string;
  headers: Headers;
  body: Uint8Array<ArrayBuffer> | undefined;
  signal: AbortSignal | undefined;
  redirect: RequestRedirect;
}> {
  const from = input instanceof Request ? input : undefined;
  const headers = new Headers(init?.headers ?? from?.headers);
  const given = init?.body ?? undefined;
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (given !== undefined) {
    const carried = new Response(given);
    const type = carried.headers.get("content-type");
    if (type !== null && !headers.has("content-type")) headers.set("content-type", type);
    body = new Uint8Array(await carried.arrayBuffer());
  } else if (from !== undefined && from.body !== null) {
    body = new Uint8Array(await from.arrayBuffer());
  }

  return {
    url: input instanceof Request ? input.url : input instanceof URL ? input.href : input,
    method: (init?.method ?? from?.method ?? "GET").toUpperCase(),
    headers,
    body,
    signal: init?.signal ?? from?.signal ?? undefined,
    redirect: init?.redirect ?? from?.redirect ?? "follow",
  };
}

/**
 * A `fetch` that the machine behind `net` carries out, with Bun's request options.
 * @param net - The provider's connections, which must make connections of their own (`network: true`).
 */
export function machineFetch(net: Readonly<AsyncNet>): typeof fetch {
  return async (input, init) => {
    // Bun's own options, which the standard `RequestInit` type does not name.
    const option = (name: "tls" | "proxy" | "unix" | "decompress"): unknown =>
      init === undefined ? undefined : Reflect.get(init, name);
    const { url, method, headers, body, signal, redirect } = await requestOf(input, init);
    if (!headers.has("accept")) headers.set("accept", "*/*");
    if (!headers.has("accept-encoding")) headers.set("accept-encoding", DEFAULT_ACCEPT_ENCODING);
    const shared = {
      tls: tlsOptionsOf(option("tls")),
      proxy: proxyOf(option("proxy")),
      socketPath: (() => {
        const unix = option("unix");

        return typeof unix === "string" && unix !== "" ? unix : undefined;
      })(),
      decompress: option("decompress") !== false,
      signal,
    };
    /** One hop of a request: where it goes, its method, body and headers, and the hops already made. */
    type Hop = Readonly<{
      url: string;
      method: string;
      body: Uint8Array<ArrayBuffer> | undefined;
      sent: Headers;
      hops: number;
    }>;
    const follow = async (hop: Hop): Promise<Response> => {
      const response = await exchange(net, {
        ...shared,
        url: hop.url,
        method: hop.method,
        headers: [...hop.sent.entries()],
        body: hop.body,
      });
      const location = response.headers.get("location");
      if (redirect === "manual" || !REDIRECTS.has(response.status) || location === null) {
        return response;
      }
      await response.body?.cancel();
      if (redirect === "error") throw new TypeError("fetch failed: a redirect was refused");
      if (hop.hops >= MAX_REDIRECTS) throw new TypeError("fetch failed: too many redirects");
      const target = new URL(location, hop.url).href;
      // A 303, and a 301 or 302 answering a POST, turn the request into a GET with no body, as the Fetch standard says.
      const toGet =
        response.status === STATUS_SEE_OTHER
          ? hop.method !== "HEAD"
          : hop.method === "POST" &&
            response.status !== STATUS_TEMPORARY_REDIRECT &&
            response.status !== STATUS_PERMANENT_REDIRECT;
      const nextHeaders = new Headers(hop.sent);
      if (toGet) {
        for (const name of [
          "content-type",
          "content-length",
          "content-encoding",
          "content-language",
          "content-location",
        ]) {
          nextHeaders.delete(name);
        }
      }
      if (new URL(target).origin !== new URL(hop.url).origin) nextHeaders.delete("authorization");
      const followed = await follow({
        url: target,
        method: toGet ? "GET" : hop.method,
        body: toGet ? undefined : hop.body,
        sent: nextHeaders,
        hops: hop.hops + 1,
      });
      Object.defineProperty(followed, "redirected", { value: true });

      return followed;
    };

    return follow({ url, method, body, sent: headers, hops: 0 });
  };
}
