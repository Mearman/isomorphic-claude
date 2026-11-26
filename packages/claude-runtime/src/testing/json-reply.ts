/**
 * How the mock answers: the status of a plain reply, the headers every reply carries and a JSON reply.
 */
import type { ServerResponse } from "node:http";

/** The status of a reply that succeeded. */
export const OK = 200;

/** Headers every reply carries, so a page on another origin can call the mock directly. */
export const CORS = { "access-control-allow-origin": "*" };

/** Answers with JSON. */
export function sendJson(response: ServerResponse, body: object): void {
  response.writeHead(OK, { "content-type": "application/json", ...CORS });
  response.end(JSON.stringify(body));
}
