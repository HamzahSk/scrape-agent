import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import scribd from '../src/sites/scribd.js';
import {
  ScribdError,
  downloadScribdDocument,
  parseReaderDocument,
  parseScribdDocument,
  parseScribdDocumentUrl,
  parseScribdSearch,
  readScribdDocument,
  searchScribd,
  scribdToolkit,
} from '../scrapers/scribd-toolkit.js';

const SEARCH_MARKDOWN = `88,186 results for “nodejs”88,186 results

*   [JavaScript Guide](https://www.scribd.com/document/720493406/NodeJS-Essentials)![Image 1: JavaScript Guide thumbnail](https://imgv2-1-f.scribdassets.com/img/document/720493406/149x198/a/0?v=1) 321 views
184 pages
### [JavaScript Guide](https://www.scribd.com/document/720493406/NodeJS-Essentials)

Description

Covers JavaScript fundamentals, functions, objects, and arrays.
*   [Node Notes](https://www.scribd.com/document/370697540/Node-js-Notes)![Image 2: Node Notes thumbnail](https://imgv2-2-f.scribdassets.com/img/document/370697540/149x198/b/0?v=1) 2K views
333 pages
### [Node Notes](https://www.scribd.com/document/370697540/Node-js-Notes)

Description

Notes for professionals.
*   [JavaScript Guide duplicate](https://www.scribd.com/document/720493406/NodeJS-Essentials)
`;

const DOCUMENT_MARKDOWN = `# Contoh Dokumen

0 ratings 0% found this document useful (0 votes)

10 views 2 pages

Document Information

## Uploaded by

[Penulis Contoh](https://www.scribd.com/user/123/Penulis)

Download

You are on page 1

2

Isi preview pertama.

Baris kedua preview.

Recommended

[Download to read ad-free](https://www.scribd.com/oauth/signup?behavior_tag=download&doc_id=123)
`;

function readerResponse(markdown, { title = 'Test', status = 200 } = {}) {
  return new Response(
    `Title: ${title}\nURL Source: https://www.scribd.com/document/123/Test\nFinal URL: https://www.scribd.com/document/123/Test\n\nMarkdown Content:\n${markdown}`,
    { status, headers: { 'content-type': 'text/plain' } },
  );
}

function mediaResponse(chunks, { status = 200, contentType = 'application/pdf' } = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

test('parseScribdDocumentUrl menormalkan URL dokumen', () => {
  const normal = parseScribdDocumentUrl('https://www.scribd.com/document/714940737/Contoh-Dokumen');
  assert.equal(normal.id, '714940737');
  assert.equal(normal.url, 'https://www.scribd.com/document/714940737/Contoh-Dokumen');

  const localized = parseScribdDocumentUrl('http://id.scribd.com/doc/123/Judul?secret_password=abc');
  assert.equal(localized.id, '123');
  assert.equal(localized.url, 'https://www.scribd.com/document/123/Judul?secret_password=abc');

  assert.throws(() => parseScribdDocumentUrl('https://example.com/document/1/x'), /scribd\.com/);
  assert.throws(() => parseScribdDocumentUrl('https://www.scribd.com/search?query=x'), /bukan halaman dokumen/);
  assert.throws(() => parseScribdDocumentUrl('javascript:alert(1)'), /HTTP atau HTTPS/);
});

test('parseReaderDocument memisahkan header dan markdown', () => {
  const parsed = parseReaderDocument(
    'Title: Halo\nURL Source: https://www.scribd.com/document/1/X\nFinal URL: https://www.scribd.com/document/1/X\n\nMarkdown Content:\n# Isi\n\nTeks',
  );
  assert.equal(parsed.title, 'Halo');
  assert.equal(parsed.finalUrl, 'https://www.scribd.com/document/1/X');
  assert.match(parsed.markdown, /^# Isi/m);
});

test('parseScribdSearch mengambil metadata, views, halaman, dan deskripsi', () => {
  const results = parseScribdSearch(SEARCH_MARKDOWN, { limit: 10 });
  assert.equal(results.length, 2);
  assert.equal(results[0].id, '720493406');
  assert.equal(results[0].views, 321);
  assert.equal(results[0].pages, 184);
  assert.match(results[0].description, /JavaScript fundamentals/);
  assert.equal(results[1].views, 2000);
  assert.equal(results[1].pages, 333);
});

test('parseScribdDocument membaca metadata dan preview, tanpa menganggap halaman signup sebagai unduhan', () => {
  const result = parseScribdDocument(DOCUMENT_MARKDOWN, {
    sourceUrl: 'https://www.scribd.com/document/714940737/Contoh-Dokumen',
  });
  assert.equal(result.id, '714940737');
  assert.equal(result.title, 'Contoh Dokumen');
  assert.equal(result.uploader.name, 'Penulis Contoh');
  assert.equal(result.views, 10);
  assert.equal(result.pages, 2);
  assert.equal(result.preview.page, 1);
  assert.equal(result.preview.text, 'Isi preview pertama.\n\nBaris kedua preview.');
  assert.equal(result.download.available, false);
  assert.equal(result.download.requires_login, true);
});

test('parseScribdDocument mendeteksi URL PDF langsung bila benar-benar ada', () => {
  const markdown = `${DOCUMENT_MARKDOWN}\n[Download PDF](https://cdn.test/document.pdf)\n`;
  const result = parseScribdDocument(markdown, {
    sourceUrl: 'https://www.scribd.com/document/123/Test',
  });
  assert.equal(result.download.available, true);
  assert.equal(result.download.url, 'https://cdn.test/document.pdf');
  assert.equal(result.download.requires_login, false);
});

test('searchScribd memanggil reader publik dan mengembalikan envelope', async () => {
  let seenUrl;
  const envelope = await searchScribd('nodejs', {
    limit: 2,
    fetchImpl: async (url) => {
      seenUrl = String(url);
      return readerResponse(SEARCH_MARKDOWN, { title: 'Search | Scribd' });
    },
  });

  assert.match(seenUrl, /^https:\/\/r\.jina\.ai\/http:\/\/www\.scribd\.com\/search\?/);
  assert.match(seenUrl, /query=nodejs/);
  assert.equal(envelope.success, true);
  assert.equal(envelope.source, 'scribd-public');
  assert.equal(envelope.result.total, 88186);
  assert.equal(envelope.result.results.length, 2);
});

test('readScribdDocument memakai URL kanonik dan mengembalikan preview', async () => {
  let seenUrl;
  const envelope = await readScribdDocument('http://id.scribd.com/doc/714940737/Contoh', {
    fetchImpl: async (url) => {
      seenUrl = String(url);
      return readerResponse(DOCUMENT_MARKDOWN, { title: 'Fallback title' });
    },
  });

  assert.equal(seenUrl, 'https://r.jina.ai/http://www.scribd.com/document/714940737/Contoh');
  assert.equal(envelope.result.title, 'Contoh Dokumen');
  assert.match(envelope.result.preview.text, /preview pertama/);
});

test('fetch reader menolak CAPTCHA tanpa mencoba melewatinya', async () => {
  await assert.rejects(
    () =>
      searchScribd('nodejs', {
        fetchImpl: async () => new Response('<title>Client Challenge</title>', { status: 200 }),
      }),
    (error) => error instanceof ScribdError && error.code === 'SCRIBD_CHALLENGE',
  );
});

test('downloadScribdDocument menolak dokumen tanpa URL unduhan sah', async () => {
  await assert.rejects(
    () =>
      downloadScribdDocument('https://www.scribd.com/document/123/Test', '/tmp/tidak-dipakai.pdf', {
        fetchImpl: async () => readerResponse(DOCUMENT_MARKDOWN),
      }),
    (error) => error instanceof ScribdError && error.code === 'SCRIBD_AUTH_REQUIRED',
  );
});

test('downloadScribdDocument mengunduh URL PDF eksplisit ke disk', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'scribd-download-'));
  const target = path.join(dir, 'nested', 'document.pdf');
  let sentCookie;
  const envelope = await downloadScribdDocument(
    'https://www.scribd.com/document/123/Test',
    target,
    {
      downloadUrl: 'https://files.test/document.pdf',
      cookie: 'session=rahasia',
      fetchImpl: async (_url, init) => {
        sentCookie = init.headers.cookie;
        return mediaResponse(['%PDF-1.7\n', 'contoh']);
      },
    },
  );

  assert.equal(envelope.success, true);
  assert.equal(envelope.result.file.bytes, 15);
  assert.equal(sentCookie, undefined);
  assert.equal(await readFile(target, 'utf8'), '%PDF-1.7\ncontoh');
});

test('downloadScribdDocument mengirim cookie hanya ke host Scribd', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'scribd-cookie-'));
  let sentCookie;
  await downloadScribdDocument(
    'https://www.scribd.com/document/123/Test',
    path.join(dir, 'document.pdf'),
    {
      downloadUrl: 'https://html.scribdassets.com/document.pdf',
      cookie: 'session=rahasia',
      fetchImpl: async (_url, init) => {
        sentCookie = init.headers.cookie;
        return mediaResponse(['%PDF']);
      },
    },
  );
  assert.equal(sentCookie, 'session=rahasia');
});

test('adapter scribd otomatis memilih pencarian untuk input non-URL', async () => {
  const envelope = await scribd.run({
    input: 'nodejs',
    options: { limit: '1' },
    fetchImpl: async () => readerResponse(SEARCH_MARKDOWN),
  });
  assert.equal(scribd.kind, 'web');
  assert.equal(envelope.source, 'scribd-public');
  assert.equal(envelope.result.query, 'nodejs');
  assert.equal(envelope.result.results.length, 1);
});

test('scribdToolkit default function merutekan pencarian dan pembacaan dokumen', async () => {
  const search = await scribdToolkit('nodejs', {
    limit: 1,
    fetchImpl: async () => readerResponse(SEARCH_MARKDOWN),
  });
  assert.equal(search.result.query, 'nodejs');

  const document = await scribdToolkit('https://www.scribd.com/document/123/Test', {
    fetchImpl: async () => readerResponse(DOCUMENT_MARKDOWN),
  });
  assert.equal(document.result.title, 'Contoh Dokumen');
});
