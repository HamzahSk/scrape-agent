import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import snaptikToolkit, {
   SnaptikError,
   chooseDownload,
   collectDownloadLinks,
   fileNameFor,
   normalizeFormat,
   validateTiktokUrl,
} from '../scrapers/snaptik-toolkit.js';
import snaptik from '../src/sites/snaptik.js';

const SHORT_URL = 'https://vt.tiktok.com/ZSs7YHBNJ/';
const CANONICAL_URL = 'https://www.tiktok.com/@svndradav/video/7623277464097246471?_r=1';
const API_URL = 'https://snaptik.fi/api/tiktok';

const API_DATA = {
   status: 'tunnel',
   extract_source: 'app_api',
   title: '#a7x #avengedsevenfold',
   description: '#a7x #avengedsevenfold',
   statistics: { play_count: 17973, digg_count: 458, comment_count: 2, share_count: 135 },
   artist: 'Demo Artist',
   cover: 'https://cdn.test/cover.jpg',
   dynamic_cover: 'https://cdn.test/dynamic.webp',
   cover_alternates: ['https://cdn.test/cover-2.jpg'],
   duration: 26,
   audio: 'https://music.test/source.mp3',
   music_duration: 58,
   download_link: {
      no_watermark_hd: 'https://f2.snaptik.fit/tiktok/download?key=hd',
      no_watermark: 'https://f2.snaptik.fit/tiktok/download?key=sd',
      watermark_hd: 'https://f2.snaptik.fit/tiktok/download?key=whd',
      watermark: 'https://f2.snaptik.fit/tiktok/download?key=w',
      mp3: 'https://f2.snaptik.fit/tiktok/download?key=mp3',
   },
   author: {
      nickname: 'Demo Artist',
      uniqueId: 'svndradav',
      signature: 'demo',
      avatar: 'https://cdn.test/avatar.jpg',
      avatarThumb: 'https://cdn.test/avatar-thumb.jpg',
   },
};

function jsonResponse(data, status = 200) {
   return new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' },
   });
}

function mediaResponse(body, { status = 200, contentType = 'video/mp4' } = {}) {
   return new Response(body, {
      status,
      headers: {
         'content-type': contentType,
         'content-length': String(Buffer.byteLength(body)),
         'content-disposition': 'attachment; filename="server-file.mp4"',
      },
   });
}

function routingFetch({ apiReplies = [API_DATA], onApi } = {}) {
   const seen = [];
   let apiCalls = 0;
   const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      seen.push({ target, init });

      if (target === API_URL) {
         if (onApi) onApi(apiCalls, init);
         const reply = apiReplies[Math.min(apiCalls, apiReplies.length - 1)];
         apiCalls += 1;
         return reply instanceof Response ? reply : jsonResponse(reply);
      }

      if (target === SHORT_URL) {
         return new Response(null, { status: 301, headers: { location: CANONICAL_URL } });
      }

      if (init.method === 'HEAD' && target.startsWith('https://f2.snaptik.fit/tiktok/download')) {
         return new Response(null, {
            status: 206,
            headers: {
               'content-type': target.includes('mp3') ? 'audio/mpeg' : 'video/mp4',
               'content-length': '12345',
               'content-disposition': 'attachment; filename="tiktok_video_no_watermark.mp4"',
            },
         });
      }

      if (target.startsWith('https://f2.snaptik.fit/tiktok/download')) {
         return mediaResponse('media-bytes', {
            contentType: target.includes('mp3') ? 'audio/mpeg' : 'video/mp4',
         });
      }

      throw new Error(`URL tak terduga: ${target}`);
   };
   return { fetchImpl, seen, apiCalls: () => apiCalls };
}

test('validateTiktokUrl menerima URL pendek/panjang dan menolak host lain', () => {
   assert.equal(validateTiktokUrl(SHORT_URL), SHORT_URL);
   assert.equal(validateTiktokUrl(CANONICAL_URL), CANONICAL_URL);
   assert.equal(validateTiktokUrl(`Cek video ini ${SHORT_URL} ya`), SHORT_URL);
   assert.equal(validateTiktokUrl('vt.tiktok.com/ZSs7YHBNJ'), 'https://vt.tiktok.com/ZSs7YHBNJ');
   assert.throws(() => validateTiktokUrl('https://instagram.com/p/abc'), /TikTok/);
   assert.throws(() => validateTiktokUrl(''), /kosong/);
   assert.throws(() => validateTiktokUrl('bukan url'), /tidak valid/);
});

test('normalizeFormat menerima alias video/audio/HD', () => {
   assert.equal(normalizeFormat('auto'), 'auto');
   assert.equal(normalizeFormat('mp3'), 'audio');
   assert.equal(normalizeFormat('no-watermark-hd'), 'no_watermark_hd');
   assert.equal(normalizeFormat('HD.mp4'), 'no_watermark_hd');
   assert.equal(normalizeFormat('photo-slideshow'), 'slideshow');
   assert.throws(() => normalizeFormat('9000p'), /tidak didukung/);
});

test('collectDownloadLinks dan chooseDownload memilih video HD terbaik', () => {
   const links = collectDownloadLinks(API_DATA);
   assert.equal(links.no_watermark_hd, API_DATA.download_link.no_watermark_hd);
   assert.equal(links.mp3, API_DATA.download_link.mp3);
   assert.deepEqual(chooseDownload(links, 'auto'), {
      key: 'no_watermark_hd',
      url: 'https://f2.snaptik.fit/tiktok/download?key=hd',
      urls: ['https://f2.snaptik.fit/tiktok/download?key=hd'],
      multiple: false,
   });
   assert.equal(chooseDownload(links, 'audio').key, 'mp3');
   assert.throws(() => chooseDownload(links, 'zip'), /tidak tersedia/);
});

test('fileNameFor menghasilkan ekstensi sesuai format dan membersihkan judul', () => {
   assert.equal(fileNameFor('a/b:c*?', 'video'), 'abc-no-watermark.mp4');
   assert.equal(fileNameFor('lagu demo', 'audio'), 'lagu demo-audio.mp3');
   assert.equal(fileNameFor('', 'audio'), 'tiktok-audio.mp3');
});

test('snaptikToolkit mengikuti alur resolve -> POST API -> pilih video HD', async () => {
   const { fetchImpl, seen } = routingFetch();
   const envelope = await snaptikToolkit(SHORT_URL, { fetchImpl });

   assert.equal(envelope.success, true);
   assert.equal(envelope.source, 'snaptik');
   assert.equal(envelope.result.video_id, '7623277464097246471');
   assert.equal(envelope.result.resolved_url, CANONICAL_URL);
   assert.equal(envelope.result.format, 'no_watermark_hd');
   assert.equal(envelope.result.quality, 'hd');
   assert.equal(envelope.result.download_url, API_DATA.download_link.no_watermark_hd);
   assert.equal(envelope.result.content_type, 'video/mp4');
   assert.equal(envelope.result.content_length, 12345);
   assert.equal(envelope.result.file_name, '#a7x #avengedsevenfold-no-watermark-hd.mp4');
   assert.deepEqual(envelope.result.available_formats, [
      'no_watermark_hd',
      'no_watermark',
      'watermark_hd',
      'watermark',
      'mp3',
   ]);
   assert.equal(envelope.result.author.unique_id, 'svndradav');

   const apiCall = seen.find((call) => call.target === API_URL);
   assert.equal(apiCall.init.method, 'POST');
   assert.equal(apiCall.init.headers.origin, 'https://snaptik.fi');
   assert.equal(apiCall.init.headers['content-type'], 'application/json');
   assert.deepEqual(JSON.parse(apiCall.init.body), { url: SHORT_URL });
});

test('snaptikToolkit memilih audio MP3 saat format audio', async () => {
   const { fetchImpl } = routingFetch();
   const envelope = await snaptikToolkit(SHORT_URL, { fetchImpl, format: 'audio' });
   assert.equal(envelope.result.format, 'mp3');
   assert.equal(envelope.result.download_url, API_DATA.download_link.mp3);
   assert.equal(envelope.result.file_name, '#a7x #avengedsevenfold-audio.mp3');
   assert.equal(envelope.result.content_type, 'audio/mpeg');
});

test('snaptikToolkit meretry API 5xx lalu sukses', async () => {
   const { fetchImpl, apiCalls } = routingFetch({
      apiReplies: [jsonResponse({ error: 'server sibuk' }, 503), API_DATA],
   });
   const envelope = await snaptikToolkit(SHORT_URL, { fetchImpl, retries: 1, probe: false });
   assert.equal(envelope.success, true);
   assert.equal(apiCalls(), 2);
});

test('snaptikToolkit mengembalikan error terstruktur untuk format tidak tersedia', async () => {
   const { fetchImpl } = routingFetch();
   await assert.rejects(
      () => snaptikToolkit(SHORT_URL, { fetchImpl, format: 'zip' }),
      (error) => {
         assert.ok(error instanceof SnaptikError);
         assert.equal(error.code, 'SNAPTIK_FORMAT_UNAVAILABLE');
         return true;
      },
   );
});

test('snaptikToolkit mengunduh audio ke disk tanpa Chromium', async () => {
   const dir = await mkdtemp(path.join(os.tmpdir(), 'snaptik-test-'));
   const outputPath = path.join(dir, 'nested', 'audio.mp3');
   const { fetchImpl } = routingFetch();

   const envelope = await snaptikToolkit(SHORT_URL, { fetchImpl, format: 'audio', outputPath });
   assert.equal(await readFile(outputPath, 'utf8'), 'media-bytes');
   assert.equal(envelope.result.file.path, outputPath);
   assert.equal(envelope.result.file.bytes, 11);
   assert.equal(envelope.result.content_length, 11);
});

test('snaptikToolkit tidak menghapus file lama bila outputPath sudah ada', async () => {
   const dir = await mkdtemp(path.join(os.tmpdir(), 'snaptik-existing-'));
   const outputPath = path.join(dir, 'audio.mp3');
   await writeFile(outputPath, 'file-lama', 'utf8');
   const { fetchImpl } = routingFetch();

   await assert.rejects(
      () => snaptikToolkit(SHORT_URL, { fetchImpl, format: 'audio', outputPath }),
      (error) => {
         assert.equal(error.code, 'SNAPTIK_FILE_EXISTS');
         return true;
      },
   );
   assert.equal(await readFile(outputPath, 'utf8'), 'file-lama');
});

test('adapter src/sites/snaptik.js memakai scraper standalone', async () => {
   assert.equal(snaptik.name, 'snaptik');
   assert.equal(snaptik.kind, 'web');
   assert.equal(snaptik.target, 'https://snaptik.fi/id/download-tiktok-video');

   const { fetchImpl } = routingFetch();
   const envelope = await snaptik.run({
      input: SHORT_URL,
      options: { format: 'audio' },
      fetchImpl,
   });
   assert.equal(envelope.source, 'snaptik');
   assert.equal(envelope.result.format, 'mp3');

   await assert.rejects(() => snaptik.run({ options: {} }), /Sertakan URL TikTok/);
});
