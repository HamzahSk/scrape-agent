import assert from 'node:assert/strict';
import test from 'node:test';

import { createClient } from '../src/core/client.js';
import { ScrapeError } from '../src/core/errors.js';

function makeResponse(body, { status = 200, setCookies = [], contentType = 'application/json' } = {}) {
  const headers = new Headers({ 'content-type': contentType });
  headers.getSetCookie = () => setCookies;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    url: 'https://situs.test/',
    headers,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

test('getText menyimpan cookie dan mengirim UA', async () => {
  const calls = [];
  const client = createClient({
    baseUrl: 'https://situs.test',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return makeResponse('<html></html>', { setCookies: ['sess=abc; Path=/'], contentType: 'text/html' });
    },
  });

  const response = await client.getText('/tools/x');
  assert.equal(response.data, '<html></html>');
  assert.equal(client.cookies.get('sess'), 'abc');
  assert.match(calls[0].init.headers['user-agent'], /Mozilla/);
});

test('postJson mengirim JSON, csrf, cookie, dan origin', async () => {
  const calls = [];
  const client = createClient({
    baseUrl: 'https://situs.test',
    cookies: undefined,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return makeResponse({ success: true, data: { ok: 1 } }, { setCookies: ['tok=1; Path=/'] });
    },
  });

  client.cookies.set({ sess: 'abc' });
  client.useHeaders({ 'x-csrf-token': 'csrf-123', origin: 'https://situs.test' });
  const response = await client.postJson('/api/analyze', { url: 'https://youtu.be/x' });

  assert.deepEqual(response.data, { success: true, data: { ok: 1 } });
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{"url":"https://youtu.be/x"}');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers['x-csrf-token'], 'csrf-123');
  assert.equal(calls[0].init.headers.cookie, 'sess=abc');
  assert.equal(client.cookies.get('tok'), '1');
});

test('error 5xx di-retry lalu sukses', async () => {
  let calls = 0;
  const client = createClient({
    baseUrl: 'https://situs.test',
    backoffMs: 1,
    retries: 2,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? makeResponse({ message: 'server down' }, { status: 503 })
        : makeResponse({ success: true });
    },
  });

  const response = await client.getJson('/api');
  assert.equal(calls, 2);
  assert.deepEqual(response.data, { success: true });
});

test('error 404 tidak di-retry dan pesan provider dipakai', async () => {
  let calls = 0;
  const client = createClient({
    baseUrl: 'https://situs.test',
    backoffMs: 1,
    retries: 2,
    fetchImpl: async () => {
      calls += 1;
      return makeResponse({ message: 'video tidak ditemukan' }, { status: 404 });
    },
  });

  await assert.rejects(
    () => client.getJson('/api'),
    (error) => {
      assert.ok(error instanceof ScrapeError);
      assert.equal(error.status, 404);
      assert.equal(error.message, 'video tidak ditemukan');
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('limit_reached dipetakan ke kode khusus', async () => {
  const client = createClient({
    baseUrl: 'https://situs.test',
    backoffMs: 1,
    retries: 0,
    fetchImpl: async () => makeResponse({ message: 'limit harian', limit_reached: true }, { status: 429 }),
  });

  await assert.rejects(
    () => client.getJson('/api'),
    (error) => {
      assert.equal(error.code, 'SCRAPE_LIMIT_REACHED');
      return true;
    },
  );
});

test('JSON rusak menghasilkan SCRAPE_BAD_JSON', async () => {
  const client = createClient({
    baseUrl: 'https://situs.test',
    retries: 0,
    fetchImpl: async () => makeResponse('bukan json', { contentType: 'text/html' }),
  });

  await assert.rejects(
    () => client.getJson('/api'),
    (error) => {
      assert.equal(error.code, 'SCRAPE_BAD_JSON');
      return true;
    },
  );
});

test('route ke host lain ditolak', async () => {
  const client = createClient({ baseUrl: 'https://situs.test', fetchImpl: async () => makeResponse({}) });
  await assert.rejects(() => client.getJson('https://evil.test/api'), /host lain/);
});
