import { describe, expect, it } from "vitest";
import {
  isAnthropicHost,
  isAnthropicTarget,
  isLoopbackName,
  isUnder,
  RELAY_MODE_LOCAL,
  RELAY_MODE_REMOTE,
  relayAddress,
  relayTarget,
} from "./relay.ts";

const RELAY = "http://127.0.0.1:18795/relay";

describe("the host relay's names", () => {
  it("takes a domain to stand for itself and every name under it, and nothing that only ends the same", () => {
    expect(isUnder("api.anthropic.com", "anthropic.com")).toBe(true);
    expect(isUnder("ANTHROPIC.COM", "anthropic.com")).toBe(true);
    expect(isUnder("notanthropic.com", "anthropic.com")).toBe(false);
    expect(isUnder("anthropic.com.example", "anthropic.com")).toBe(false);
  });

  it("counts the API, the sign-in service and claude.ai as Anthropic's", () => {
    for (const host of ["api.anthropic.com", "platform.claude.com", "claude.ai", "claude.com"]) {
      expect(isAnthropicHost(host)).toBe(true);
    }
    expect(isAnthropicHost("example.com")).toBe(false);
  });

  it("knows the loopback names and the whole 127 network", () => {
    for (const host of ["127.0.0.1", "127.1.2.3", "localhost", "[::1]"]) {
      expect(isLoopbackName(host)).toBe(true);
    }
    expect(isLoopbackName("128.0.0.1")).toBe(false);
    expect(isLoopbackName("localhost.example.com")).toBe(false);
  });
});

describe("relayAddress", () => {
  it("puts the scheme, the authority, the path and the query under the relay", () => {
    expect(relayAddress(RELAY, "https://api.anthropic.com/v1/messages?beta=true")).toBe(
      `${RELAY}/https/api.anthropic.com/v1/messages?beta=true`,
    );
    expect(relayAddress(RELAY, "http://[::1]:8080/x")).toBe(`${RELAY}/http/[::1]:8080/x`);
  });

  it("leaves the page's own origin, other schemes and what is not an address alone", () => {
    expect(relayAddress(RELAY, "http://127.0.0.1:18795/gw/18081/v1/messages")).toBeUndefined();
    expect(relayAddress(RELAY, "blob:http://127.0.0.1:18795/abc")).toBeUndefined();
    expect(relayAddress(RELAY, "wss://example.com/socket")).toBeUndefined();
    expect(relayAddress(RELAY, "not an address")).toBeUndefined();
  });

  it("never carries a user name or password into the relay address", () => {
    expect(relayAddress(RELAY, "https://user:secret@example.com/p")).toBe(
      `${RELAY}/https/example.com/p`,
    );
  });
});

describe("isAnthropicTarget and relay mode constants", () => {
  it("accepts default-port https targets on Anthropic hosts and exposes mode header values", () => {
    const ok = relayTarget("/relay/https/api.anthropic.com/v1/messages");
    const withPort = relayTarget("/relay/https/api.anthropic.com:8443/v1/messages");
    const plainHttp = relayTarget("/relay/http/api.anthropic.com/v1/messages");
    const thirdParty = relayTarget("/relay/https/example.com/v1/messages");

    expect(ok).toBeDefined();
    expect(ok !== undefined && isAnthropicTarget(ok)).toBe(true);
    expect(withPort !== undefined && isAnthropicTarget(withPort)).toBe(false);
    expect(plainHttp !== undefined && isAnthropicTarget(plainHttp)).toBe(false);
    expect(thirdParty !== undefined && isAnthropicTarget(thirdParty)).toBe(false);
    expect(RELAY_MODE_LOCAL).toBe("1");
    expect(RELAY_MODE_REMOTE).toBe("remote");
  });
});
