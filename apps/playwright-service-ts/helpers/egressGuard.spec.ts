/**
 * helpers/egressGuard.ts: the scrape is refused when any answer came from a non-public address.
 *
 * Unit tests with fake responses, then one test against a real Chromium (only when CHROME_PATH points at a
 * Chromium build): it shows that Playwright reports every redirect hop as a response with the address the
 * connection really went to, which is what the guard relies on and what the route guard cannot see.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { EgressTracker, isNonPublicAddress, privateHopInChain, refuseWebSockets, type RequestLike, type ResponseLike } from './egressGuard';

test('non-public addresses: loopback, RFC 1918, link-local and metadata, CGN, ULA, unspecified, mapped', () => {
  for (const address of [
    '127.0.0.1', '127.8.9.10', '10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.1',
    '169.254.169.254', '169.254.170.2', '100.64.0.1', '0.0.0.0', '255.255.255.255', '224.0.0.1',
    '::1', '[::1]', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0',
    '::ffff:127.0.0.1', '::ffff:169.254.170.2', '::ffff:10.1.2.3',
    'not-an-ip', '',
    // IPv6 outside 2000::/3, which ipaddr.js may still call "unicast": IPv4-compatible, discard-only, NAT64.
    '::7f00:1', '::127.0.0.1', '::102:304', '100::1', '64:ff9b::7f00:1', '4000::1', 'e000::1',
  ]) {
    assert.equal(isNonPublicAddress(address), true, address);
  }
});

test('public unicast addresses pass, IPv4 written as IPv6 included', () => {
  for (const address of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '[2a00:1450::1]', '::ffff:8.8.8.8']) {
    assert.equal(isNonPublicAddress(address), false, address);
  }
});

type Hop = { url: string; ip: string | null };

/** A Playwright-shaped redirect chain: hops[0] redirected to hops[1] ... the last is the final response. */
const chain = (hops: Hop[]): ResponseLike[] => {
  const requests: RequestLike[] = [];
  const responses: ResponseLike[] = [];
  hops.forEach((hop, i) => {
    responses.push({
      url: () => hop.url,
      serverAddr: async () => (hop.ip === null ? null : { ipAddress: hop.ip, port: 80 }),
      request: () => requests[i],
    });
    requests.push({
      redirectedFrom: () => (i === 0 ? null : requests[i - 1]),
      response: async () => responses[i],
    });
  });
  return responses;
};

test('a public page redirecting to a private address: the private hop is found', async () => {
  const responses = chain([
    { url: 'https://public.example/start', ip: '93.184.216.34' },
    { url: 'http://169.254.170.2/v2/metadata', ip: '169.254.170.2' },
  ]);
  assert.deepEqual(await privateHopInChain(responses[1]), {
    url: 'http://169.254.170.2/v2/metadata',
    ipAddress: '169.254.170.2',
  });
});

test('a private hop in the middle of the chain is found even when the last hop is public', async () => {
  const responses = chain([
    { url: 'https://a.example/', ip: '93.184.216.34' },
    { url: 'http://127.0.0.1:3002/v1/crawl/x', ip: '127.0.0.1' },
    { url: 'https://b.example/', ip: '8.8.8.8' },
  ]);
  assert.equal((await privateHopInChain(responses[2]))?.ipAddress, '127.0.0.1');
});

test('DNS rebinding: a public-looking name that connected to a private address is found', async () => {
  const [only] = chain([{ url: 'https://rebind.example/', ip: '10.0.0.7' }]);
  assert.equal((await privateHopInChain(only))?.url, 'https://rebind.example/');
});

test('a navigation hop whose address cannot be read, or that has no response, is refused (fail closed)', async () => {
  const unknown = chain([
    { url: 'https://a.example/', ip: '93.184.216.34' },
    { url: 'https://b.example/', ip: null },
  ]);
  assert.deepEqual(await privateHopInChain(unknown[1]), { url: 'https://b.example/', ipAddress: 'unknown' });

  const [final] = chain([{ url: 'https://c.example/', ip: '93.184.216.34' }]);
  const orphan: ResponseLike = {
    ...final,
    request: () => ({
      redirectedFrom: () => ({ redirectedFrom: () => null, response: async () => null }),
      response: async () => final,
    }),
  };
  assert.equal((await privateHopInChain(orphan))?.ipAddress, 'unknown');
});

test('the first hop that left public space is the one named', async () => {
  const responses = chain([
    { url: 'https://a.example/', ip: '93.184.216.34' },
    { url: 'http://10.0.0.1/one', ip: '10.0.0.1' },
    { url: 'http://127.0.0.1/two', ip: '127.0.0.1' },
  ]);
  assert.equal((await privateHopInChain(responses[2]))?.url, 'http://10.0.0.1/one');
});

test('an all-public chain, and no response at all, pass', async () => {
  const responses = chain([
    { url: 'https://a.example/', ip: '93.184.216.34' },
    { url: 'https://www.a.example/', ip: '2606:4700:4700::1111' },
  ]);
  assert.equal(await privateHopInChain(responses[1]), null);
  assert.equal(await privateHopInChain(null), null);
});

test('the tracker: the first private answer of the context wins; unknown addresses and failures are not held against it', async () => {
  const tracker = new EgressTracker();
  const [publicPage] = chain([{ url: 'https://a.example/', ip: '93.184.216.34' }]);
  const [cached] = chain([{ url: 'https://a.example/cached.js', ip: null }]);
  const failing: ResponseLike = {
    url: () => 'https://a.example/gone',
    serverAddr: async () => {
      throw new Error('target closed');
    },
    request: () => ({ redirectedFrom: () => null, response: async () => null }),
  };
  tracker.observe(publicPage);
  tracker.observe(cached);
  tracker.observe(failing);
  assert.equal(await tracker.verdict(), null);

  const [xhr] = chain([{ url: 'http://192.168.0.10/api', ip: '192.168.0.10' }]);
  const [later] = chain([{ url: 'http://127.0.0.1/', ip: '127.0.0.1' }]);
  tracker.observe(xhr);
  tracker.observe(later);
  assert.deepEqual(await tracker.verdict(), { url: 'http://192.168.0.10/api', ipAddress: '192.168.0.10' });
});

test('real Chromium: every redirect hop is a response carrying its real server address', { skip: !process.env.CHROME_PATH }, async () => {
  const { chromium } = await import('playwright');
  const server = http.createServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { Location: '/inner' });
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"secret":"from-inside"}');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext();
    const tracker = new EgressTracker();
    const seen: string[] = [];
    context.on('response', response => {
      seen.push(new URL(response.url()).pathname);
      tracker.observe(response);
    });
    const page = await context.newPage();
    const final = await page.goto(`http://127.0.0.1:${port}/start`);

    assert.deepEqual(seen.slice(0, 2), ['/start', '/inner']);
    // Chromium reports the address of the redirect hop itself, not only of the final response.
    const redirectHop = await final!.request().redirectedFrom()!.response();
    assert.equal((await redirectHop!.serverAddr())?.ipAddress, '127.0.0.1');
    const hop = await privateHopInChain(final);
    assert.deepEqual(hop, { url: `http://127.0.0.1:${port}/start`, ipAddress: '127.0.0.1' });
    assert.equal((await tracker.verdict())?.url, `http://127.0.0.1:${port}/start`);
    await context.close();
  } finally {
    await browser.close();
    server.close();
  }
});

test('real Chromium: page script cannot open a WebSocket once refused (and can without, so the test sees one)', { skip: !process.env.CHROME_PATH }, async () => {
  const { chromium } = await import('playwright');
  let upgrades = 0;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>page</body></html>');
  });
  server.on('upgrade', (_req, socket) => {
    upgrades++;
    socket.destroy();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] });
  const openSocket = async (guarded: boolean): Promise<void> => {
    const context = await browser.newContext();
    if (guarded) await refuseWebSockets(context);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.evaluate(
      wsUrl =>
        new Promise<void>(resolve => {
          const ws = new WebSocket(wsUrl);
          ws.onopen = ws.onerror = ws.onclose = () => resolve();
          setTimeout(resolve, 2000);
        }),
      `ws://127.0.0.1:${port}/inside`,
    );
    await context.close();
  };
  try {
    await openSocket(false);
    assert.equal(upgrades, 1, 'control: without the guard the server sees the WebSocket upgrade');
    await openSocket(true);
    assert.equal(upgrades, 1, 'with refuseWebSockets the upgrade never reaches the server');
  } finally {
    await browser.close();
    server.close();
  }
});
