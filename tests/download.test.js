import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { downloadToFile } from '../src/core/download.js';

function mediaResponse(chunks, { status = 200, contentType = 'video/mp4' } = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    body,
    headers: new Headers({ 'content-type': contentType }),
  };
}

test('downloadToFile menulis berkas dan melaporkan ukuran', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'scrape-dl-'));
  const target = path.join(dir, 'nested', 'video.mp4');

  const result = await downloadToFile('https://cdn.test/v.mp4', target, {
    fetchImpl: async () => mediaResponse(['halo ', 'dunia']),
  });

  assert.equal(result.bytes, 10);
  assert.equal(result.content_type, 'video/mp4');
  assert.equal(await readFile(target, 'utf8'), 'halo dunia');
});

test('downloadToFile menolak halaman HTML', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'scrape-dl-'));
  await assert.rejects(
    () =>
      downloadToFile('https://cdn.test/v.mp4', path.join(dir, 'x.mp4'), {
        fetchImpl: async () => mediaResponse(['<html>error</html>'], { contentType: 'text/html' }),
      }),
    /HTTP 200/,
  );
});

test('downloadToFile menghapus berkas bila melebihi batas', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'scrape-dl-'));
  const target = path.join(dir, 'besar.mp4');

  await assert.rejects(
    () =>
      downloadToFile('https://cdn.test/v.mp4', target, {
        maxBytes: 4,
        fetchImpl: async () => mediaResponse(['1234', '5678']),
      }),
    /melebihi batas/,
  );

  await assert.rejects(() => stat(target), /ENOENT/);
});

test('downloadToFile menolak maxBytes tidak valid', async () => {
  await assert.rejects(
    () => downloadToFile('https://cdn.test/v.mp4', '/tmp/x.mp4', { maxBytes: 0 }),
    TypeError,
  );
});
