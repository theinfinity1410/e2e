import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { assert, expect, it } from 'vitest';
import { connectChromium } from '../../src/chromium/launch.ts';
import { connectClient } from '../helpers/cdp-client.ts';
import { closeRemoteChrome, launchRemoteChrome } from '../helpers/cdp-host.ts';

function isTcpAddress(value: ReturnType<Server['address']>): value is AddressInfo {
  return value !== null && typeof value !== 'string';
}

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();

  if (!isTcpAddress(address)) throw new Error('test server has no TCP address');

  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((cause) => cause ? reject(cause) : resolve()));
}

it('sends authorization during CDP discovery without adding it to page requests', async () => {
  const remote = await launchRemoteChrome();
  const handshakeHeaders: (string | undefined)[] = [];
  const pageHeaders: (string | undefined)[] = [];

  const server = createServer((request, response) => {
    if (request.url?.startsWith('/devtools/')) {
      handshakeHeaders.push(request.headers.authorization);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${request.headers.host}${new URL(remote.endpoint).pathname}` }));
    } else {
      pageHeaders.push(request.headers.authorization);
      response.end('<title>Test app</title>');
    }
  });
  server.on('upgrade', (request, socket, head) => {
    handshakeHeaders.push(request.headers.authorization);
    const { hostname, port, host } = new URL(remote.endpoint);
    const upstream = connect(Number(port), hostname, () => {
      const headers = { ...request.headers, host };
      upstream.write(`GET ${request.url} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${String(value)}\r\n`).join('')}\r\n`);
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  try {
    const url = await listen(server);
    const client = await connectClient(`${url}/devtools`, { Authorization: 'Bearer synthetic-token' });

    try {
      const page = await client.newTab();
      await page.goto(`${url}/app`);
      expect(await page.evaluate('document.title')).toBe('Test app');
      expect(handshakeHeaders).toEqual(['Bearer synthetic-token', 'Bearer synthetic-token']);
      expect(pageHeaders.length).toBeGreaterThan(0);
      expect(pageHeaders.every((header) => header === undefined)).toBe(true);
    } finally {
      await client.close();
    }
  } finally {
    await close(server);
    await closeRemoteChrome(remote);
  }
});

it.each([
  'Unauthorized',
  'Authorization Bearer synthetic-token, token synthetic-token',
])('sanitizes rejected WebSocket upgrades with reason %s', async (reason) => {
  const server = createServer();
  server.on('upgrade', (_request, socket) => {
    socket.end(`HTTP/1.1 401 ${reason}\r\nContent-Length: 0\r\n\r\n`);
  });

  try {
    const endpoint = (await listen(server)).replace('http:', 'ws:');

    const cause = await connectChromium({ endpoint, headers: { Authorization: 'Bearer synthetic-token' } }, { timeoutMs: 5_000 }).catch((error: unknown) => error);
    assert(cause instanceof Error, 'the server rejected the WebSocket upgrade');
    expect(cause.message).toBe('CDP connection failed; check the endpoint, handshake headers, and connection timeout');
    expect(cause.stack).not.toContain('synthetic-token');
    expect(cause.cause).toBeUndefined();
  } finally {
    await close(server);
  }
});
