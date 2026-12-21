/**
 * Where Chromium actually connected, checked after the fact.
 *
 * The route guard in api.ts (assertSafeTargetUrl) looks at a request's URL before it goes out, which leaves
 * two ways to a private address:
 *   - a redirect: Playwright calls a route handler only for the first URL of a redirect chain, so a public
 *     page answering `302 Location: http://127.0.0.1/...` is followed without the guard seeing the hop;
 *   - DNS rebinding: the guard resolves the name itself, then Chromium resolves it again when it connects,
 *     and the two answers need not agree.
 *
 * Both end on a connection to an address the guard never saw. Every response carries the address its
 * connection really went to (Response.serverAddr()), so this module records every response of a context,
 * redirect hops included, and the scrape is refused, before any of its body is returned, if one came from an
 * address that is not public unicast. The request itself has been sent by then: stopping the connection
 * needs the resolved IP pinned for Chromium (a guarding proxy), which this does not do.
 */
import IPAddr from 'ipaddr.js';

/** What this module reads of a Playwright Response. */
export interface ResponseLike {
  url(): string;
  serverAddr(): Promise<{ ipAddress: string; port: number } | null>;
  request(): RequestLike;
}

/** What this module reads of a Playwright Request. */
export interface RequestLike {
  redirectedFrom(): RequestLike | null;
  response(): Promise<ResponseLike | null>;
}

export interface PrivateAnswer {
  readonly url: string;
  readonly ipAddress: string;
}

const GLOBAL_UNICAST_V6 = IPAddr.parseCIDR('2000::/3');

/**
 * True unless `address` is a public unicast IP. Brackets and an IPv6 zone id are dropped, an IPv4 address
 * written as IPv6 (::ffff:a.b.c.d) is judged as the IPv4 address it is, and anything that is not an IP at
 * all counts as private (fail closed: this is the address of a connection, it can only be an IP). An IPv6
 * address must also lie in 2000::/3, the only global unicast space, as the app's own check requires
 * (ipaddr.js calls e.g. the IPv4-compatible ::7f00:1 "unicast").
 */
export const isNonPublicAddress = (address: string): boolean => {
  const bare = address.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (!IPAddr.isValid(bare)) return true;
  const parsed = IPAddr.process(bare);
  if (parsed.range() !== 'unicast') return true;
  return parsed.kind() === 'ipv6' && !(parsed as IPAddr.IPv6).match(GLOBAL_UNICAST_V6 as [IPAddr.IPv6, number]);
};

/** What this module needs of a Playwright BrowserContext to refuse WebSockets. */
export interface WebSocketRouter {
  routeWebSocket(url: RegExp, handler: (ws: { close(): Promise<void> | void }) => unknown): Promise<void>;
}

/**
 * Closes every WebSocket a page opens, before it connects. Neither the route guard nor the response check
 * sees a WebSocket (no route, no response event), so page script could otherwise open ws:// to an internal or
 * rebinding host and write what it receives into the page. A crawler has no use for WebSockets.
 */
export const refuseWebSockets = (context: WebSocketRouter): Promise<void> =>
  context.routeWebSocket(/.*/, ws => ws.close());

/**
 * Records the address of every response it is shown; `verdict()` waits for all of them and returns the first
 * one that came from a non-public address, or null. A response whose address is unknown (served from cache,
 * or the address could not be read) is not held against the page: there was no new connection to judge.
 */
export class EgressTracker {
  private readonly pending: Promise<void>[] = [];
  private blocked: PrivateAnswer | null = null;

  observe(response: ResponseLike): void {
    this.pending.push(this.check(response));
  }

  async verdict(): Promise<PrivateAnswer | null> {
    // Responses observed while waiting are awaited too.
    for (let seen = 0; seen < this.pending.length; seen = this.pending.length) {
      await Promise.all(this.pending.slice(seen));
    }
    return this.blocked;
  }

  private async check(response: ResponseLike): Promise<void> {
    let address: { ipAddress: string } | null;
    try {
      address = await response.serverAddr();
    } catch {
      return;
    }
    if (address && isNonPublicAddress(address.ipAddress) && !this.blocked) {
      this.blocked = { url: response.url(), ipAddress: address.ipAddress };
    }
  }
}

/**
 * The main navigation's whole redirect chain, checked hop by hop: the final response and every redirect
 * response before it (Request.redirectedFrom()). Every hop must have come from a public unicast address; a hop
 * whose address cannot be read, or whose response is missing, is refused too (a navigation hop is always a fresh
 * connection in a new context, so Chromium knows its address). The first hop refused, or null.
 */
export const privateHopInChain = async (finalResponse: ResponseLike | null): Promise<PrivateAnswer | null> => {
  if (!finalResponse) return null;
  const hops: Array<{ url: string; response: ResponseLike | null }> = [
    { url: finalResponse.url(), response: finalResponse },
  ];
  for (let request = finalResponse.request().redirectedFrom(); request; request = request.redirectedFrom()) {
    const response = await request.response().catch(() => null);
    hops.push({ url: response?.url() ?? '(redirect hop without a response)', response });
  }
  // Oldest hop first, so the answer names where the chain first left public space.
  for (const hop of hops.reverse()) {
    const address = hop.response ? await hop.response.serverAddr().catch(() => null) : null;
    if (!address) return { url: hop.url, ipAddress: 'unknown' };
    if (isNonPublicAddress(address.ipAddress)) return { url: hop.url, ipAddress: address.ipAddress };
  }
  return null;
};
