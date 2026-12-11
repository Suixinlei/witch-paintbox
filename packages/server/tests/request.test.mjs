import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fetchLocalModel, outboundTarget } from '../request.mjs';

const withLoopbackHost = async (value, run) => {
  const previous = process.env.PAINTBOX_LOOPBACK_HOST;
  if (value === undefined) delete process.env.PAINTBOX_LOOPBACK_HOST;
  else process.env.PAINTBOX_LOOPBACK_HOST = value;
  try { await run(); } finally {
    if (previous === undefined) delete process.env.PAINTBOX_LOOPBACK_HOST;
    else process.env.PAINTBOX_LOOPBACK_HOST = previous;
  }
};

test('outboundTarget keeps every host when no loopback host is configured', async () => {
  await withLoopbackHost(undefined, () => {
    for (const url of ['http://127.0.0.1:1234/v1', 'http://localhost:8080/v1', 'https://api.example.com/v1']) {
      assert.equal(outboundTarget(url).href, new URL(url).href);
    }
  });
});

test('outboundTarget rewrites only loopback hosts, keeping port, path and protocol', async () => {
  await withLoopbackHost('host.docker.internal', () => {
    assert.equal(outboundTarget('http://127.0.0.1:1234/v1').href, 'http://host.docker.internal:1234/v1');
    assert.equal(outboundTarget('http://localhost:8080/v1/chat').href, 'http://host.docker.internal:8080/v1/chat');
    assert.equal(outboundTarget('http://[::1]:1234/v1').href, 'http://host.docker.internal:1234/v1');
    assert.equal(outboundTarget('https://127.0.0.1:8443/v1').href, 'https://host.docker.internal:8443/v1');
    assert.equal(outboundTarget('https://api.example.com/v1').href, 'https://api.example.com/v1');
  });
});

test('fetchLocalModel reaches a loopback server through the configured host', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ path: req.url }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    // localhost -> 127.0.0.1 keeps the test deterministic on hosts where localhost resolves to ::1 first.
    await withLoopbackHost('127.0.0.1', async () => {
      const response = await fetchLocalModel(`http://localhost:${port}/v1/models`, {
        method: 'POST', headers: {}, body: '{}', signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { path: '/v1/models' });
    });
  } finally {
    server.close();
    await once(server, 'close');
  }
});