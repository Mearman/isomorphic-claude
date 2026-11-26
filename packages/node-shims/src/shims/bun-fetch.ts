/** The request options Bun's `fetch` takes beyond the standard ones that the shim carries out itself, because a browser's `fetch` ignores them. */
interface BunRequestInit extends RequestInit {
  /** Bun compresses the request body in this encoding and sends `content-encoding` with it. */
  compress?: unknown;
}

/** The one encoding Claude Code asks Bun's `fetch` to compress a request body in. */
const GZIP = "gzip";

/**
 * The options a browser's `fetch` needs to make the request Bun's `fetch` would make for `init`: with `compress: "gzip"`, the body gzipped, `content-encoding: gzip` set and `compress` left out; any other options unchanged.
 * @throws When `compress` names any other encoding, so a request is never sent uncompressed when the CLI asked for it compressed.
 */
export async function bunRequestInit(
  init: BunRequestInit | undefined,
): Promise<RequestInit | undefined> {
  if (init?.compress === undefined) return init;
  const { compress, ...rest } = init;
  if (compress !== GZIP) {
    throw new Error(
      `fetch cannot compress a request body as ${typeof compress === "string" ? compress : typeof compress}`,
    );
  }
  const source = rest.body === undefined ? null : new Response(rest.body).body;
  if (source === null) return rest;
  const headers = new Headers(rest.headers);
  headers.set("content-encoding", GZIP);

  return {
    ...rest,
    headers,
    body: await new Response(source.pipeThrough(new CompressionStream(GZIP))).arrayBuffer(),
  };
}
