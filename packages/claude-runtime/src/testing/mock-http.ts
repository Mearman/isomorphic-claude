import type { ServerResponse } from "node:http";

export const OK = 200;

/** Headers every reply carries, so a page on another origin can call the mock directly. */
export const CORS = { "access-control-allow-origin": "*" };

/** Answers with JSON, with status `status`. */
export function sendJson(response: ServerResponse, body: object, status = OK): void {
  response.writeHead(status, { "content-type": "application/json", ...CORS });
  response.end(JSON.stringify(body));
}
