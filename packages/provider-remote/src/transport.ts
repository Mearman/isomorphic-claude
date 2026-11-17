/**
 * What carries the contract's messages: one request out, its response back. A transport knows nothing of the operations, only that a message has an `id` and the response to it has the same one.
 */

/** A connection to a provider that runs elsewhere. */
export interface Transport {
  /** Sends a request message and resolves with the response message that has its `id`. Rejects when the connection ends first. */
  send: (message: Readonly<{ id: number }>) => Promise<unknown>;
  /** Ends the connection. Requests still waiting reject. */
  close: () => void;
}
