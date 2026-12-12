import { describe, expect, it } from "vitest";
import { trustedForwarders } from "./forwarders.ts";

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("the peers that may say the address of their client", () => {
  it("are the private networks and this host when no list is given", () => {
    const forwarders = trustedForwarders(undefined);
    for (const address of [
      "10.1.2.3",
      "172.20.0.5",
      "192.168.1.1",
      "127.0.0.1",
      "::1",
      "::ffff:10.0.0.2",
    ]) {
      expect(forwarders.trusts(address), address).toBe(true);
    }
    expect(forwarders.trusts("203.0.113.7")).toBe(false);
  });

  it("are only those listed: host names resolved, all their addresses, addresses and networks", async () => {
    let proxy = ["172.20.0.5"];
    const forwarders = trustedForwarders("proxy, proxy-tls, 10.9.0.0/16, fd00::7", {
      lookup: async (name) => {
        if (name === "proxy") return proxy;
        throw new Error("ENOTFOUND");
      },
      refreshMs: 20,
    });
    try {
      await settle();
      expect(forwarders.trusts("172.20.0.5")).toBe(true);
      expect(forwarders.trusts("::ffff:172.20.0.5")).toBe(true);
      expect(forwarders.trusts("10.9.3.4")).toBe(true);
      expect(forwarders.trusts("fd00::7")).toBe(true);
      // Another service of the same private network: counted by its own address.
      expect(forwarders.trusts("172.20.0.9")).toBe(false);
      // The proxy restarts with another address: trusted at the next resolution, the old one no more.
      proxy = ["172.20.0.12"];
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(forwarders.trusts("172.20.0.12")).toBe(true);
      expect(forwarders.trusts("172.20.0.5")).toBe(false);
    } finally {
      forwarders.close();
    }
  });

  it("stops the service at start-up on an entry that is none of them", () => {
    expect(() => trustedForwarders("proxy, not a host")).toThrow(/not a host/);
    expect(() => trustedForwarders("10.0.0.0/x")).toThrow(/10\.0\.0\.0\/x/);
  });
});
