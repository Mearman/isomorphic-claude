import { z } from "zod";
import { MAX_GATEWAY_PORT, relayPolicyFrom } from "./proxy.ts";
import { startServer } from "./server.ts";

/** The server's settings, which `start-ui` passes in the environment. */
const environment = z
  .object({
    HOST: z.string(),
    PORT: z.coerce.number().int().min(0).max(MAX_GATEWAY_PORT),
    PAGE_DIR: z.string(),
    BUNDLE_DIR: z.string(),
  })
  .parse(process.env);

const running = await startServer({
  host: environment.HOST,
  port: environment.PORT,
  pageDir: environment.PAGE_DIR,
  relay: relayPolicyFrom(process.env),
});
console.log(`serving http://${running.host}:${String(running.port)}/`);
