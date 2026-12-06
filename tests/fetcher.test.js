import assert from 'node:assert/strict';
import test from 'node:test';

import { fetchTarget } from '../src/core/fetcher.js';

function response(body, init = {}) {
  return {
    ok: init.status ? init.status < 400 : true,
    status: init.status ?? 200,
    url: init.url ?? 'https://example.com',
    headers: new Headers({ 'content-type': init.contentType ?? 'text/html' }),
    text: async () => body,
    json: async () => JSON.parse(body),
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  };
}

test('fetchTarget mengembalikan body teks dan status', async () => {
  const result = await fetchTarget('https://example.com', {
    fetchImpl: async () => response('<h1>halo</h1>'),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body, '<h1>halo</h1>');
});

test('fetchTarget mendukung as=json', async () => {
  const result = await fetchTarget('https://example.com/api', {
    as: 'json',
    fetchImpl: async () => response('{"ok":true}'),
  });
  assert.deepEqual(result.body, { ok: true });
});

test('fetchTarget retry pada 5xx lalu sukses', async () => {
  let calls = 0;
  const result = await fetchTarget('https://example.com', {
    backoffMs: 1,
    retries: 2,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? response('down', { status: 503 }) : response('pulih');
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.body, 'pulih');
});

test('fetchTarget tidak retry pada 404', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      fetchTarget('https://example.com/hilang', {
        backoffMs: 1,
        retries: 2,
        fetchImpl: async () => {
          calls += 1;
          return response('nope', { status: 404 });
        },
      }),
    /HTTP 404/,
  );
  assert.equal(calls, 1);
});

test('fetchTarget menyerah setelah semua percobaan gagal', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      fetchTarget('https://example.com', {
        backoffMs: 1,
        retries: 1,
        fetchImpl: async () => {
          calls += 1;
          throw new Error('network down');
        },
      }),
    /network down/,
  );
  assert.equal(calls, 2);
});
