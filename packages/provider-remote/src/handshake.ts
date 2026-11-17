/**
 * The first message of a connection: the client shows the token it was given, and the server answers whether it was accepted. Nothing else is read from a connection before it is.
 */
import { z } from "zod";

/** The close code for a connection whose token was refused. */
export const CLOSE_UNAUTHORISED = 4401;

/** The close code for a connection refused because another is already open. */
export const CLOSE_BUSY = 4409;

/** The close code for a message that is not valid for the protocol. */
export const CLOSE_BAD_MESSAGE = 4400;

/** The hello a client sends. */
export const helloSchema = z.object({ v: z.literal(1), hello: z.string().min(1) });

/** The answer to a hello that was accepted. */
export const welcomeSchema = z.object({ v: z.literal(1), welcome: z.literal(true) });
