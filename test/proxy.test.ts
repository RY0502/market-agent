import test from 'node:test';
import assert from 'node:assert/strict';
import { createRotatingProxyFetch, type WebshareProxy } from '../src/proxy.js';

const fakeProxies: WebshareProxy[] = [
  { id: 'p1', username: 'u1', password: 'pw1', proxy_address: '1.1.1.1', port: 8001, valid: true, country_code: 'US' },
  { id: 'p2', username: 'u2', password: 'pw2', proxy_address: '2.2.2.2', port: 8002, valid: true, country_code: 'GB' },
  { id: 'p3', username: 'u3', password: 'pw3', proxy_address: '3.3.3.3', port: 8003, valid: true, country_code: 'DE' },
];

test('direct 200 bypasses proxy pool completely', async () => {
  let listCalled = 0;
  const fn = createRotatingProxyFetch({
    apiKey: 'tok',
    listProxies: async () => { listCalled++; return fakeProxies; },
    directFetch: async () => new Response('ok', { status: 200 }),
  });
  const res = await fn('https://example.com/file.csv');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
  assert.equal(listCalled, 0);
});

test('direct 403 switches to rotating proxies, remembers working proxy, and closes dispatchers', async () => {
  let directCalls = 0;
  const closed: string[] = [];
  const usedProxies: string[] = [];

  const fn = createRotatingProxyFetch({
    apiKey: 'tok',
    maxProxyAttempts: 3,
    listProxies: async () => fakeProxies,
    directFetch: async () => { directCalls++; return new Response('blocked', { status: 403 }); },
    createDispatcher: (proxyUrl) => ({
      id: proxyUrl,
      close: async () => { closed.push(proxyUrl); },
    }) as any,
    proxyFetch: async (_input, init) => {
      const dispatcher = (init as any)?.dispatcher;
      const id: string = dispatcher?.id ?? '';
      usedProxies.push(id);
      if (usedProxies.length === 1) return new Response('proxy-403', { status: 403 });
      return new Response('csv-data', { status: 200, headers: { 'content-type': 'text/csv' } });
    },
  });

  const r1 = await fn('https://example.com/1.csv');
  assert.equal(r1.status, 200);
  assert.equal(await r1.text(), 'csv-data');
  assert.equal(directCalls, 1);
  assert.equal(usedProxies.length, 2);
  assert.equal(closed.length, 2);

  // Second call should skip blocked direct IP and try the remembered working proxy first
  const winner = usedProxies[1]!;
  const r2 = await fn('https://example.com/2.csv');
  assert.equal(r2.status, 200);
  assert.equal(directCalls, 1, 'Should not retry blocked direct IP');
  assert.equal(usedProxies[2], winner, 'Should reuse winning proxy first');
  assert.equal(closed.length, 3);
});

test('404 via working proxy returns immediately without rotating through rest of pool', async () => {
  let proxyCalls = 0;
  const fn = createRotatingProxyFetch({
    apiKey: 'tok',
    forceProxy: true,
    maxProxyAttempts: 3,
    listProxies: async () => fakeProxies,
    createDispatcher: () => ({ close: async () => {} }),
    proxyFetch: async () => { proxyCalls++; return new Response('', { status: 404 }); },
  });
  const res = await fn('https://example.com/holiday.zip');
  assert.equal(res.status, 404);
  assert.equal(proxyCalls, 1);
});

test('without proxy API key, direct 403 is returned untouched', async () => {
  const fn = createRotatingProxyFetch({
    apiKey: '',
    directFetch: async () => new Response('blocked', { status: 403 }),
  });
  const res = await fn('https://example.com/file.csv');
  assert.equal(res.status, 403);
});

test('each proxy attempt receives a fresh non-aborted timeout signal even if caller signal timed out', async () => {
  const seenAborted: boolean[] = [];
  const fn = createRotatingProxyFetch({
    apiKey: 'tok',
    maxProxyAttempts: 2,
    listProxies: async () => fakeProxies,
    directFetch: async () => { throw new DOMException('Timed out', 'TimeoutError'); },
    createDispatcher: () => ({ close: async () => {} }),
    proxyFetch: async (_input, init) => {
      seenAborted.push(Boolean(init?.signal?.aborted));
      return new Response('ok', { status: 200 });
    },
  });
  const expired = AbortSignal.abort(new DOMException('Caller timed out', 'TimeoutError'));
  const res = await fn('https://example.com/file.csv', { signal: expired });
  assert.equal(res.status, 200);
  assert.deepEqual(seenAborted, [false]);
});
