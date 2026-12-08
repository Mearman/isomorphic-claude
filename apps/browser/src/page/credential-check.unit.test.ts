import { describe, expect, it, vi } from "vitest";
import { testCredential } from "./credential-check.ts";

describe("testCredential", () => {
  it("rejects empty secret credentials without calling fetch", async () => {
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
    const result = await testCredential({
      credential: { kind: "apiKey", value: "   " },
      gatewayPort: "18081",
      origin: "http://127.0.0.1:4173",
      hasRelay: true,
      hasHeldSignIn: false,
      fetchImpl,
    });

    expect(result).toEqual({ kind: "error", summary: "Enter a credential first" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("tests an OAuth setup token over the local relay with oauth-2025-04-20", async () => {
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () =>
      Promise.resolve(
        new Response(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }), { status: 200 }),
      ),
    );
    const result = await testCredential({
      credential: { kind: "oauthToken", value: "sk-ant-oat01-secret" },
      gatewayPort: "18081",
      origin: "http://127.0.0.1:4173",
      hasRelay: true,
      hasHeldSignIn: false,
      fetchImpl,
    });

    expect(result).toEqual({ kind: "ok", summary: "Credential accepted (2 models)" });
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:4173/relay/https/api.anthropic.com/v1/models",
      {
        method: "GET",
        headers: {
          "anthropic-version": "2023-06-01",
          Authorization: "Bearer sk-ant-oat01-secret",
          "anthropic-beta": "oauth-2025-04-20",
        },
      },
    );
  });

  it("reports organisation CORS blocks distinctly on direct browser requests without leaking secrets", async () => {
    const secret = "sk-ant-oat01-do-not-leak";
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            type: "error",
            error: {
              type: "authentication_error",
              message:
                "CORS requests are not allowed for this Organization because of its settings.",
            },
          }),
          { status: 401 },
        ),
      ),
    );
    const result = await testCredential({
      credential: { kind: "oauthToken", value: secret },
      gatewayPort: "18081",
      origin: "https://mearman.github.io",
      hasRelay: false,
      hasHeldSignIn: false,
      fetchImpl,
    });

    expect(result.kind).toBe("error");
    expect(result.summary).toContain("CORS");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(fetchImpl).toHaveBeenCalledWith("https://api.anthropic.com/v1/models", {
      method: "GET",
      headers: {
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
        Authorization: `Bearer ${secret}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
    });
  });

  it("checks apiKey directly with x-api-key when hasRelay is false", async () => {
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () =>
      Promise.resolve(new Response(JSON.stringify({ data: [{ id: "claude" }] }), { status: 200 })),
    );
    const result = await testCredential({
      credential: { kind: "apiKey", value: "sk-ant-api03-key" },
      gatewayPort: "18081",
      origin: "https://mearman.github.io",
      hasRelay: false,
      hasHeldSignIn: false,
      fetchImpl,
    });

    expect(result).toEqual({ kind: "ok", summary: "Credential accepted (1 model)" });
    expect(fetchImpl).toHaveBeenCalledWith("https://api.anthropic.com/v1/models", {
      method: "GET",
      headers: {
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
        "x-api-key": "sk-ant-api03-key",
      },
    });
  });

  it("checks the gateway port over /gw/<port>/v1/models when relayed and explains static limits otherwise", async () => {
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () =>
      Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
    );
    const badPort = await testCredential({
      credential: { kind: "gateway", value: "" },
      gatewayPort: "80",
      origin: "http://127.0.0.1:4173",
      hasRelay: true,
      hasHeldSignIn: false,
      fetchImpl,
    });
    expect(badPort.kind).toBe("error");
    expect(fetchImpl).not.toHaveBeenCalled();

    const staticGateway = await testCredential({
      credential: { kind: "gateway", value: "" },
      gatewayPort: "18081",
      origin: "https://mearman.github.io",
      hasRelay: false,
      hasHeldSignIn: false,
      fetchImpl,
    });
    expect(staticGateway.kind).toBe("error");

    const okGateway = await testCredential({
      credential: { kind: "gateway", value: "" },
      gatewayPort: "18081",
      origin: "http://127.0.0.1:4173",
      hasRelay: true,
      hasHeldSignIn: false,
      fetchImpl,
    });
    expect(okGateway).toEqual({ kind: "ok", summary: "Gateway reachable (0 models)" });
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:4173/gw/18081/v1/models", {
      method: "GET",
      headers: { "anthropic-version": "2023-06-01" },
    });
  });

  it("reports signIn status honestly for held credentials, local relay, and static hosting", async () => {
    expect(
      (
        await testCredential({
          credential: { kind: "signIn", value: "" },
          gatewayPort: "18081",
          origin: "http://127.0.0.1:4173",
          hasRelay: true,
          hasHeldSignIn: true,
        })
      ).kind,
    ).toBe("ok");

    expect(
      (
        await testCredential({
          credential: { kind: "signIn", value: "" },
          gatewayPort: "18081",
          origin: "http://127.0.0.1:4173",
          hasRelay: true,
          hasHeldSignIn: false,
        })
      ).kind,
    ).toBe("info");

    const staticSignIn = await testCredential({
      credential: { kind: "signIn", value: "" },
      gatewayPort: "18081",
      origin: "https://mearman.github.io",
      hasRelay: false,
      hasHeldSignIn: false,
    });
    expect(staticSignIn.kind).toBe("error");
    expect(staticSignIn.detail).toContain("static hosting");
  });

  it("validates custom relayUrl and routes signIn, gateway, and model probes through it when valid", async () => {
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () =>
      Promise.resolve(new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 })),
    );

    const invalid = await testCredential({
      credential: { kind: "apiKey", value: "sk-ant-api03-key" },
      gatewayPort: "18081",
      origin: "https://mearman.github.io",
      hasRelay: false,
      hasHeldSignIn: false,
      relayUrl: "ftp://bad-relay",
      fetchImpl,
    });
    expect(invalid).toEqual({ kind: "error", summary: "Relay URL must be a valid http(s) URL" });
    expect(fetchImpl).not.toHaveBeenCalled();

    const signInWithRelay = await testCredential({
      credential: { kind: "signIn", value: "" },
      gatewayPort: "18081",
      origin: "https://mearman.github.io",
      hasRelay: false,
      hasHeldSignIn: false,
      relayUrl: "  https://relay.example.com/  ",
    });
    expect(signInWithRelay).toEqual({
      kind: "info",
      summary: "Ready for /login in Terminal mode",
    });

    const gatewayWithRelay = await testCredential({
      credential: { kind: "gateway", value: "" },
      gatewayPort: "18081",
      origin: "https://mearman.github.io",
      hasRelay: false,
      hasHeldSignIn: false,
      relayUrl: "https://relay.example.com/",
      fetchImpl,
    });
    expect(gatewayWithRelay).toEqual({ kind: "ok", summary: "Gateway reachable (1 model)" });
    expect(fetchImpl).toHaveBeenLastCalledWith("https://relay.example.com/gw/18081/v1/models", {
      method: "GET",
      headers: { "anthropic-version": "2023-06-01" },
    });

    const keyWithRelay = await testCredential({
      credential: { kind: "apiKey", value: "sk-ant-api03-key" },
      gatewayPort: "18081",
      origin: "https://mearman.github.io",
      hasRelay: false,
      hasHeldSignIn: false,
      relayUrl: "  http://127.0.0.1:4173/  ",
      fetchImpl,
    });
    expect(keyWithRelay).toEqual({ kind: "ok", summary: "Credential accepted (1 model)" });
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "http://127.0.0.1:4173/relay/https/api.anthropic.com/v1/models",
      {
        method: "GET",
        headers: {
          "anthropic-version": "2023-06-01",
          "x-api-key": "sk-ant-api03-key",
        },
      },
    );
  });

  it("routes Anthropic credentials via /relay on hosted relays while refusing loopback gateways", async () => {
    const fetchImpl = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () =>
      Promise.resolve(new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 })),
    );

    const oauthResult = await testCredential({
      credential: { kind: "oauthToken", value: "sk-ant-oat01-hosted" },
      gatewayPort: "18081",
      origin: "https://isomorphic-claude.pages.dev",
      hasRelay: true,
      hasGateway: false,
      hasHeldSignIn: false,
      fetchImpl,
    });
    expect(oauthResult).toEqual({ kind: "ok", summary: "Credential accepted (1 model)" });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://isomorphic-claude.pages.dev/relay/https/api.anthropic.com/v1/models",
      {
        method: "GET",
        headers: {
          "anthropic-version": "2023-06-01",
          Authorization: "Bearer sk-ant-oat01-hosted",
          "anthropic-beta": "oauth-2025-04-20",
        },
      },
    );

    const hostedGateway = await testCredential({
      credential: { kind: "gateway", value: "" },
      gatewayPort: "18081",
      origin: "https://isomorphic-claude.pages.dev",
      hasRelay: true,
      hasGateway: false,
      hasHeldSignIn: false,
      fetchImpl,
    });
    expect(hostedGateway).toEqual({
      kind: "error",
      summary: "Loopback gateway requires the local page server",
    });

    const hostedSignIn = await testCredential({
      credential: { kind: "signIn", value: "" },
      gatewayPort: "18081",
      origin: "https://isomorphic-claude.pages.dev",
      hasRelay: true,
      hasGateway: false,
      hasHeldSignIn: false,
    });
    expect(hostedSignIn.kind).toBe("info");
    expect(hostedSignIn.detail).toContain("code");
  });
});
