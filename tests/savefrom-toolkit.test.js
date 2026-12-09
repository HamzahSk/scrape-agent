import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import savefrom, {
   SavefromError,
   chooseOption,
   extractYoutubeId,
   fileNameFor,
   parseConvertResponse,
   resolveConverterUrl,
   savefromToolkit,
   signRequestBody,
   validateVideoUrl,
} from '../scrapers/savefrom-toolkit.js';

const VIDEO_URL = 'https://youtu.be/6WHizJ8CSPY';
const API_URL = 'https://api-wh.savefrom.co.id/api/convert';
const CONVERTER_URL = 'https://du.sf-converter.com/convert?payload=abc';
const CDN_URL = 'https://nsf-test.sf-converter.com/prod-new/download/token';
const TASK_URL = 'https://du.sf-converter.com/go?t=task123&p=xyz';

const API_DATA = {
   id: '6WHizJ8CSPY',
   cipher: false,
   meta: {
      title: 'Demo/Video: Test',
      source: 'https://www.youtube.com/watch?v=6WHizJ8CSPY',
      duration: '1:05',
      tags: 'alpha, beta',
      subtitle: { token: 'token', language: ['en'] },
   },
   thumb: 'https://media.sf-converter.com/thumb.jpg',
   url: [
      {
         url: CONVERTER_URL,
         ext: 'mp4',
         name: 'MP4',
         quality: '720',
         subname: '720',
         type: 'mp4',
         isConverterUI: true,
         attr: { target: '_blank' },
      },
      {
         url: 'https://rr1---sn-test.googlevideo.com/videoplayback?x=1',
         name: 'MP4',
         subname: '360',
         type: 'mp4',
         ext: 'mp4',
         downloadable: true,
         quality: '360',
         qualityNumber: 360,
         contentLength: 4321,
         itag: '18',
         attr: {},
      },
   ],
   stream: {
      mp4: {
         360: { url: '#local-converter', format: 'mp4', quality: '360p', streams: ['/local-converter?data=video'] },
      },
      mp3: {
         320: { url: '#local-converter', format: 'mp3', quality: '320k', streams: ['/local-converter?data=audio'] },
      },
   },
};

function jsonResponse(data, status = 200) {
   return new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' },
   });
}

function mediaResponse(body, { status = 200, contentType = 'application/octet-stream' } = {}) {
   return new Response(body, {
      status,
      headers: {
         'content-type': contentType,
         'content-range': `bytes 0-0/${Buffer.byteLength(body)}`,
         'content-disposition': 'attachment; filename="Demo Video.mp4"',
      },
   });
}

function routingFetch({ apiData = API_DATA, converterResponse, taskReplies = [], onRequest } = {}) {
   const seen = [];
   let taskCalls = 0;
   const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      const method = init.method ?? 'GET';
      seen.push({ target, method, init });

      if (onRequest) onRequest(target, init);

      if (target === API_URL) {
         if (apiData instanceof Response) return apiData;
         return jsonResponse(apiData);
      }

      if (target === CONVERTER_URL) {
         if (converterResponse) return converterResponse;
         return new Response(null, { status: 302, headers: { location: CDN_URL } });
      }

      if (target === TASK_URL) {
         return new Response(null, { status: 302, headers: { location: TASK_URL } });
      }

      if (/\/tasks\/task123\/(touch|status)/.test(target)) {
         const reply = taskReplies[Math.min(taskCalls, taskReplies.length - 1)] ?? {};
         if (target.includes('/touch')) {
            return new Response(null, { status: 204 });
         }
         taskCalls += 1;
         return jsonResponse(reply);
      }

      if (target === CDN_URL) {
         if (method === 'GET' && init.headers?.Range) {
            return new Response('x', {
               status: 206,
               headers: {
                  'content-type': 'application/octet-stream',
                  'content-range': 'bytes 0-0/4321',
                  'content-disposition': 'attachment; filename="Demo Video.mp4"',
               },
            });
         }
         return mediaResponse('fake-video-bytes', { contentType: 'video/mp4' });
      }

      if (/googlevideo\.com/.test(target)) {
         return mediaResponse('direct-bytes', { contentType: 'video/mp4' });
      }

      throw new Error(`URL tak terduga: ${target}`);
   };
   return { fetchImpl, seen, taskCalls: () => taskCalls };
}

test('validateVideoUrl menerima URL YouTube dan menolak input kosong', () => {
   assert.equal(validateVideoUrl(VIDEO_URL), VIDEO_URL);
   assert.equal(validateVideoUrl(`Cek ${VIDEO_URL} ya`), VIDEO_URL);
   assert.equal(validateVideoUrl('youtu.be/6WHizJ8CSPY'), 'https://youtu.be/6WHizJ8CSPY');
   assert.throws(() => validateVideoUrl(''), /kosong/);
   assert.throws(() => validateVideoUrl('bukan url'), /tidak valid/);
});

test('extractYoutubeId mendukung youtu.be, watch, shorts, dan embed', () => {
   assert.equal(extractYoutubeId(VIDEO_URL), '6WHizJ8CSPY');
   assert.equal(extractYoutubeId('https://www.youtube.com/watch?v=6WHizJ8CSPY&t=1'), '6WHizJ8CSPY');
   assert.equal(extractYoutubeId('https://www.youtube.com/shorts/6WHizJ8CSPY'), '6WHizJ8CSPY');
   assert.equal(extractYoutubeId('https://www.youtube.com/embed/6WHizJ8CSPY'), '6WHizJ8CSPY');
   assert.equal(extractYoutubeId('https://vimeo.com/123'), null);
});

test('signRequestBody menghasilkan HMAC-SHA256 yang cocok dengan halaman SaveFrom', () => {
   const params = signRequestBody(VIDEO_URL, { timestamp: 1796740395757 });
   assert.equal(params.get('sf_url'), VIDEO_URL);
   assert.equal(params.get('ts'), '1796740395757');
   assert.equal(params.get('_ts'), '1796559574158');
   assert.equal(params.get('_tsc'), '0');
   assert.equal(params.get('_sv'), '2');
   assert.equal(params.get('_s'), 'b67ee75ce338c9db75c42cdbdd76604697d992af39a3f0d48401ad9e1d595b5d');
});

test('parseConvertResponse dan chooseOption memilih kualitas tertinggi', () => {
   const { meta, options } = parseConvertResponse(API_DATA);
   assert.equal(meta.title, 'Demo/Video: Test');
   assert.deepEqual(
      options.map((option) => option.key),
      ['mp4:720', 'mp4:360', 'mp3:320'],
   );
   assert.equal(options[0].provider, 'converter');
   assert.equal(options[0].downloadable, true);
   assert.equal(options[1].provider, 'direct');
   assert.equal(options[2].downloadable, false);

   assert.equal(chooseOption(options, { format: 'auto' }).key, 'mp4:720');
   assert.equal(chooseOption(options, { quality: '360' }).key, 'mp4:360');
   assert.throws(
      () => chooseOption(options, { format: 'audio' }),
      (error) => error instanceof SavefromError && error.code === 'SAVEFROM_AUDIO_UNAVAILABLE',
   );
});

test('fileNameFor membersihkan judul dan menambahkan kualitas', () => {
   assert.equal(fileNameFor('Demo/Video: Test', '720'), 'DemoVideo Test 720p.mp4');
   assert.equal(fileNameFor('Lagu', 'audio', 'mp3'), 'Lagu.mp3');
   assert.equal(fileNameFor('', '360'), 'video 360p.mp4');
});

test('savefromToolkit mengikuti alur API -> converter -> probe', async () => {
   const { fetchImpl, seen } = routingFetch();
   const envelope = await savefromToolkit(VIDEO_URL, { fetchImpl, quality: '720' });

   assert.equal(envelope.success, true);
   assert.equal(envelope.source, 'savefrom');
   assert.equal(envelope.result.video_id, '6WHizJ8CSPY');
   assert.equal(envelope.result.title, 'Demo/Video: Test');
   assert.equal(envelope.result.format, 'mp4');
   assert.equal(envelope.result.quality, '720');
   assert.equal(envelope.result.file_name, 'DemoVideo Test 720p.mp4');
   assert.equal(envelope.result.download_url, CDN_URL);
   assert.equal(envelope.result.content_length, 4321);
   assert.equal(envelope.result.duration_seconds, 65);
   assert.deepEqual(envelope.result.tags, ['alpha', 'beta']);
   assert.deepEqual(envelope.result.available_formats, ['mp4:720', 'mp4:360']);
   assert.equal(envelope.result.media.server_file_name, 'Demo Video.mp4');

   const apiCall = seen.find((call) => call.target === API_URL);
   assert.equal(apiCall.method, 'POST');
   assert.match(apiCall.init.body, /sf_url=https%3A%2F%2Fyoutu\.be%2F6WHizJ8CSPY/);
   assert.match(apiCall.init.body, /_s=[0-9a-f]{64}/);
   assert.equal(apiCall.init.headers.Origin, 'https://savefrom.co.id');

   const converterCall = seen.find((call) => call.target === CONVERTER_URL);
   assert.match(converterCall.init.headers.Accept, /text\/html/);
   assert.equal(converterCall.init.redirect, 'manual');
});

test('savefromToolkit mempoll task /go sampai downloadUrl tersedia', async () => {
   const { fetchImpl, taskCalls } = routingFetch({
      converterResponse: new Response(null, { status: 302, headers: { location: TASK_URL } }),
      taskReplies: [{ step: 2, downloadUrl: '' }, { step: 3, downloadUrl: CDN_URL }],
   });
   const envelope = await savefromToolkit(VIDEO_URL, {
      fetchImpl,
      quality: '720',
      probe: false,
      converterPollIntervalMs: 1,
      converterMaxPolls: 5,
   });

   assert.equal(envelope.result.download_url, CDN_URL);
   assert.equal(taskCalls(), 2);
});

test('resolveConverterUrl melempar error saat task gagal', async () => {
   const { fetchImpl } = routingFetch({
      converterResponse: new Response(null, { status: 302, headers: { location: TASK_URL } }),
      taskReplies: [{ step: 2, status: 'failed', downloadUrl: '' }],
   });
   await assert.rejects(
      () => resolveConverterUrl(CONVERTER_URL, { fetchImpl, pollIntervalMs: 1, maxPolls: 3 }),
      (error) => error instanceof SavefromError && error.code === 'SAVEFROM_MEDIA_UNAVAILABLE',
   );
});

test('savefromToolkit mengunduh media ke disk tanpa Chromium', async () => {
   const dir = await mkdtemp(path.join(os.tmpdir(), 'savefrom-test-'));
   const outputPath = path.join(dir, 'nested', 'video.mp4');
   const { fetchImpl } = routingFetch();

   const envelope = await savefromToolkit(VIDEO_URL, { fetchImpl, quality: '720', outputPath });
   assert.equal(await readFile(outputPath, 'utf8'), 'fake-video-bytes');
   assert.equal(envelope.result.file.path, outputPath);
   assert.equal(envelope.result.file.bytes, 16);
   assert.equal(envelope.result.file.content_type, 'video/mp4');
   assert.equal(envelope.result.file.server_file_name, 'Demo Video.mp4');
});

test('savefromToolkit tidak menghapus file lama bila outputPath sudah ada', async () => {
   const dir = await mkdtemp(path.join(os.tmpdir(), 'savefrom-existing-'));
   const outputPath = path.join(dir, 'video.mp4');
   await writeFile(outputPath, 'file-lama', 'utf8');
   const { fetchImpl } = routingFetch();

   await assert.rejects(
      () => savefromToolkit(VIDEO_URL, { fetchImpl, quality: '720', outputPath }),
      (error) => error.code === 'SAVEFROM_FILE_EXISTS',
   );
   assert.equal(await readFile(outputPath, 'utf8'), 'file-lama');
});

test('savefromToolkit mengembalikan error terstruktur saat API menolak tanda tangan', async () => {
   const { fetchImpl } = routingFetch({
      apiData: jsonResponse({ info: -1, invalid_request: true, message: 'invalid_request' }),
   });
   await assert.rejects(
      () => savefromToolkit(VIDEO_URL, { fetchImpl, retries: 0 }),
      (error) => error instanceof SavefromError && error.code === 'SAVEFROM_INVALID_REQUEST',
   );
});

test('default export sama dengan savefromToolkit', () => {
   assert.equal(savefrom, savefromToolkit);
});
