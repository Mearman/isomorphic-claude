import { z } from "zod";
import { MAX_GATEWAY_PORT } from "./proxy.ts";
import { startServer } from "./server.ts";

/** The server's settings, which `start-ui` passes in the environment. */
const environment = z
  .object({
    HOST: z.string(),
    PORT: z.coerce.number().int().min(0).max(MAX_GATEWAY_PORT),
    PAGE_DIR: z.string(),
    BUNDLE_DIR: z.string(),
    /** Host names, separated by commas, that the `/net` relay of Node http requests reaches beyond Anthropic's hosts and loopback. */
    RELAY_HOSTS: z
      .string()
      .optional()
      .transform((hosts) =>
        (hosts ?? "")
          .split(",")
          .map((host) => host.trim())
          .filter((host) => host !== ""),
      ),
    /** `1` lets the `/net` relay reach any host. */
    RELAY_ANY_HOST: z.enum(["0", "1"]).optional(),
  })
  .parse(process.env);

const running = await startServer({
  host: environment.HOST,
  port: environment.PORT,
  pageDir: environment.PAGE_DIR,
  nodeHttp: { hosts: environment.RELAY_HOSTS, anyHost: environment.RELAY_ANY_HOST === "1" },
});
console.log(`serving http://${running.host}:${String(running.port)}/`);
