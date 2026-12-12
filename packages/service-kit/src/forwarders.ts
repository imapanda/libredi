import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/**
 * Which peers may say the address of their client (X-Forwarded-For): the services of a deployment
 * that forward a client's request, such as the reverse proxy in front of the api and the MCP server
 * that calls it. Any other peer is counted by its own address, so that nothing else on the private
 * network chooses the address a client is limited by.
 */
export interface Forwarders {
  trusts(address: string): boolean;
  /** Stops resolving the names. */
  close(): void;
}

/** The variable that lists them: host names, addresses or networks, separated by commas. */
export const FORWARDERS_VARIABLE = "LIBREDI_TRUSTED_FORWARDERS";

/** How often the names are resolved again: a container that restarts has a new address. */
export const FORWARDERS_REFRESH_MS = 15_000;

/** How long an address a name gave is still believed once the name no longer gives it. */
export const FORWARDERS_GRACE_MS = 60_000;

const plain = (address: string) => address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");

/** The private networks and this host: who forwards when the variable is not set. */
function privateRanges(): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of [
    ["10.0.0.0", 8],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
  ] as const) {
    list.addSubnet(network, prefix, "ipv4");
  }
  list.addAddress("::1", "ipv6");
  list.addSubnet("fc00::", 7, "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  return list;
}

function contains(list: BlockList, address: string): boolean {
  const kind = isIP(address);
  return kind !== 0 && list.check(address, kind === 4 ? "ipv4" : "ipv6");
}

/**
 * The forwarders that `value` names (LIBREDI_TRUSTED_FORWARDERS): addresses and networks
 * (`10.0.0.5`, `172.18.0.0/16`) as given, host names resolved at once and every
 * FORWARDERS_REFRESH_MS, all their addresses (replicas). A name that does not resolve (a service of
 * a profile that is off) trusts nobody. Unset or empty: the private networks and this host, as one
 * machine without a list has it. A wrong entry stops the service at start-up.
 */
export function trustedForwarders(
  value: string | undefined,
  options: {
    readonly lookup?: (name: string) => Promise<readonly string[]>;
    readonly refreshMs?: number;
    readonly now?: () => number;
  } = {},
): Forwarders {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) {
    const ranges = privateRanges();
    return { trusts: (address) => contains(ranges, plain(address)), close: () => {} };
  }
  const fixed = new BlockList();
  const names: string[] = [];
  for (const entry of entries) {
    const [network, prefix] = entry.split("/");
    const kind = isIP(network ?? "");
    if (kind !== 0 && prefix === undefined) {
      fixed.addAddress(network as string, kind === 4 ? "ipv4" : "ipv6");
    } else if (kind !== 0 && /^\d{1,3}$/.test(prefix ?? "")) {
      fixed.addSubnet(network as string, Number(prefix), kind === 4 ? "ipv4" : "ipv6");
    } else if (/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(entry)) {
      names.push(entry);
    } else {
      throw new Error(`${FORWARDERS_VARIABLE}: "${entry}" is no host name, address or network`);
    }
  }
  const lookup =
    options.lookup ??
    (async (name: string) =>
      (await dnsLookup(name, { all: true })).map((found) => plain(found.address)));
  const now = options.now ?? Date.now;
  // Each address a name gave, and until when it is believed: a lookup that fails (a resolver that
  // hiccups) keeps the last ones for FORWARDERS_GRACE_MS, rather than counting every client as the
  // proxy's address meanwhile.
  const resolved = new Map<string, number>();
  let refreshing = false;
  let lastRefresh = Number.NEGATIVE_INFINITY;
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    lastRefresh = now();
    try {
      for (const name of names) {
        try {
          for (const address of await lookup(name)) {
            resolved.set(plain(address), now() + (options.refreshMs ?? FORWARDERS_REFRESH_MS) * 2);
          }
        } catch {
          // Not there now (a profile that is off, a container that restarts): trusted when it is.
        }
      }
      for (const [address, until] of resolved) {
        if (until + FORWARDERS_GRACE_MS <= now()) resolved.delete(address);
      }
    } finally {
      refreshing = false;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  if (names.length > 0) {
    void refresh();
    timer = setInterval(() => void refresh(), options.refreshMs ?? FORWARDERS_REFRESH_MS);
    timer.unref();
  }
  const ranges = privateRanges();
  return {
    trusts: (address) => {
      const peer = plain(address);
      if (resolved.has(peer) || contains(fixed, peer)) return true;
      // A private peer not believed may be a forwarder that just started or restarted: the names
      // are resolved again at once, at most once a second, for its next request.
      if (names.length > 0 && contains(ranges, peer) && now() - lastRefresh >= 1_000) {
        void refresh();
      }
      return false;
    },
    close: () => clearInterval(timer),
  };
}
