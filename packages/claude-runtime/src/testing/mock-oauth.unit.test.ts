import { describe, expect, it } from "vitest";
import { call } from "./http-client.ts";
import { startMockMessages } from "./mock-server.ts";

describe("the mock's OAuth endpoints", () => {
  it("answers the token endpoint with its access token and the scope asked for, recording the grant's fields", async () => {
    const tokens = await startMockMessages({ oauthToken: "probe-access" });
    try {
      const answer = await call({
        port: tokens.port,
        path: "/v1/oauth/token",
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=r&scope=user%3Ainference+user%3Aprofile",
      });

      expect(JSON.parse(answer.body)).toMatchObject({
        access_token: "probe-access",
        token_type: "Bearer",
        scope: "user:inference user:profile",
      });
      expect(tokens.requests.at(-1)?.form).toMatchObject({ grant_type: "refresh_token" });
    } finally {
      await tokens.close();
    }
  });

  it("guards its MCP server with a sign-in, sends the authorisation back to the client's redirect with its state, and lets the access token in", async () => {
    const guarded = await startMockMessages({
      mcp: { tools: [], oauth: { accessToken: "probe-mcp-access" } },
    });
    try {
      const initialize = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      });
      const refused = await call({
        port: guarded.port,
        path: "/mcp",
        method: "POST",
        body: initialize,
      });
      const back = await call({
        port: guarded.port,
        path: `/mcp-oauth/authorize?redirect_uri=${encodeURIComponent("http://localhost:45678/callback")}&state=s1`,
      });
      const admitted = await call({
        port: guarded.port,
        path: "/mcp",
        method: "POST",
        headers: { authorization: "Bearer probe-mcp-access", "content-type": "application/json" },
        body: initialize,
      });

      expect(refused.status).toBe(401);
      expect(refused.headers["www-authenticate"]).toContain(
        "/.well-known/oauth-protected-resource/mcp",
      );
      expect(back.status).toBe(302);
      expect(back.headers.location).toBe(
        "http://localhost:45678/callback?code=mock-authorisation-code&state=s1",
      );
      expect(admitted.status).toBe(200);
    } finally {
      await guarded.close();
    }
  });
});
