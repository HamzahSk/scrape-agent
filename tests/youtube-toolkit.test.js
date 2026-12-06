import assert from 'node:assert/strict';
import test from 'node:test';

import {
  youtubeToolkit,
  readPageConfig,
  validateYoutubeUrl,
  qualityMode,
  fileNameFor,
} from '../src/sites/youtube-toolkit.js';

const CONFIG = {
  csrf: 'csrf-token-1',
  routes: { analyze: '/api/analyze', progress: '/api/progress', resolve: '/api/resolve' },
  tool: { download_api: 'video_fast' },
};

const PAGE_HTML = `<html><body><script id="ytk-direct-downloader-config" type="application/json">${JSON.stringify(
  CONFIG,
)}</script></body></html>`;

function jsonBody(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url: 'https://youtubetoolkit.com/tools/video-downloader-1080p',
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(data),
    json: async () => data,
  };
}

function htmlBody(body) {
  return {
    ok: true,
    status: 200,
    url: 'https://youtubetoolkit.com/tools/video-downloader-1080p',
    headers: new Headers({ 'content-type': 'text/html' }),
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

function routingFetch({ progressReplies }) {
  let progressCalls = 0;
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    seen.push({ target, init });

    if (target.includes('/tools/video-downloader-1080p')) return htmlBody(PAGE_HTML);
    if (target.includes('/api/analyze')) {
      return jsonBody({
        success: true,
        data: {
          video_id: 'vid123',
          title: 'Judul: Demo',
          channel_title: 'Kanal Demo',
          thumbnail: 'https://img.test/t.jpg',
          duration: '3:00',
          duration_seconds: 180,
          video_options: [
            { mode: 'video:1080', label: '1080p', status_url: 'https://youtubetoolkit.com/status/1' },
            { mode: 'video:720', label: '720p', status_url: 'https://youtubetoolkit.com/status/2' },
          ],
        },
      });
    }
    if (target.includes('/api/progress')) {
      const reply = progressReplies[Math.min(progressCalls, progressReplies.length - 1)];
      progressCalls += 1;
      return jsonBody(reply);
    }
    throw new Error(`route tak terduga: ${target}`);
  };
  return { fetchImpl, seen, progressCalls: () => progressCalls };
}

test('readPageConfig mengambil csrf dan routes', () => {
  const config = readPageConfig(PAGE_HTML);
  assert.equal(config.csrf, 'csrf-token-1');
  assert.equal(config.routes.analyze, '/api/analyze');
});

test('readPageConfig menolak halaman tanpa config', () => {
  assert.throws(() => readPageConfig('<html></html>'), /Konfigurasi/);
  assert.throws(() => readPageConfig(''), /kosong/);
  assert.throws(() => readPageConfig('<script id="ytk-direct-downloader-config">{oops}</script>'), /JSON valid/);
});

test('validateYoutubeUrl menerima host resmi dan menolak lainnya', () => {
  assert.equal(validateYoutubeUrl('https://youtu.be/abc'), 'https://youtu.be/abc');
  assert.equal(validateYoutubeUrl('https://www.youtube.com/watch?v=abc'), 'https://www.youtube.com/watch?v=abc');
  assert.throws(() => validateYoutubeUrl('https://vimeo.com/1'), /YouTube/);
  assert.throws(() => validateYoutubeUrl('bukan url'), /tidak valid/);
});

test('qualityMode menormalkan input kualitas', () => {
  assert.equal(qualityMode('1080'), 'video:1080');
  assert.equal(qualityMode('1080p'), 'video:1080');
  assert.equal(qualityMode('4k'), 'video:4k');
  assert.equal(qualityMode(2160), 'video:4k');
  assert.equal(qualityMode('video:720'), 'video:720');
  assert.throws(() => qualityMode('9000'), /tidak didukung/);
});

test('fileNameFor membersihkan karakter terlarang', () => {
  assert.equal(fileNameFor('a/b:c*?', '1080'), 'abc 1080.mp4');
  assert.equal(fileNameFor('', '720'), 'youtube-video 720.mp4');
});

test('youtubeToolkit mengikuti alur page -> analyze -> progress', async () => {
  const { fetchImpl, seen } = routingFetch({
    progressReplies: [
      { success: true, ready: false, progress_url: 'https://youtubetoolkit.com/api/progress?token=1' },
      { success: true, ready: true, download_url: 'https://cdn.test/v.mp4', file_name: 'demo.mp4' },
    ],
  });

  const envelope = await youtubeToolkit('https://youtu.be/JSj0mh4HE1Q', { quality: '720', fetchImpl, pollIntervalMs: 0 });

  assert.equal(envelope.success, true);
  assert.equal(envelope.source, 'youtubetoolkit');
  assert.equal(envelope.result.video_id, 'vid123');
  assert.equal(envelope.result.quality, 'video:720');
  assert.equal(envelope.result.quality_label, '720p');
  assert.equal(envelope.result.file_name, 'demo.mp4');
  assert.equal(envelope.result.download_url, 'https://cdn.test/v.mp4');
  assert.deepEqual(envelope.result.available_qualities, ['video:1080', 'video:720']);

  const analyzeCall = seen.find((call) => call.target.includes('/api/analyze'));
  assert.equal(analyzeCall.init.headers['x-csrf-token'], 'csrf-token-1');
  assert.deepEqual(JSON.parse(analyzeCall.init.body), {
    url: 'https://youtu.be/JSj0mh4HE1Q',
    download_api: 'video_fast',
  });

  const progressCalls = seen.filter((call) => call.target.includes('/api/progress'));
  assert.equal(progressCalls.length, 2);
  assert.deepEqual(JSON.parse(progressCalls[1].init.body).progress_url, 'https://youtubetoolkit.com/api/progress?token=1');
});

test('youtubeToolkit gagal bila kualitas tidak tersedia', async () => {
  const { fetchImpl } = routingFetch({ progressReplies: [{ success: true, ready: true, download_url: 'x' }] });
  await assert.rejects(
    () => youtubeToolkit('https://youtu.be/abc', { quality: '480', fetchImpl, pollIntervalMs: 0 }),
    /tidak tersedia/,
  );
});

test('youtubeToolkit gagal bila progres tidak pernah siap', async () => {
  const { fetchImpl } = routingFetch({ progressReplies: [{ success: true, ready: false }] });
  await assert.rejects(
    () => youtubeToolkit('https://youtu.be/abc', { quality: '720', fetchImpl, maxPolls: 2, pollIntervalMs: 0 }),
    /masih diproses/,
  );
});

test('youtubeToolkit memakai route resolve bila provider bilang not available', async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    seen.push(target);
    if (target.includes('/tools/')) return htmlBody(PAGE_HTML);
    if (target.includes('/api/analyze')) {
      return jsonBody({
        success: true,
        data: {
          video_id: 'v2',
          title: 'Demo 2',
          video_options: [{ mode: 'video:1080', label: '1080p', status_url: 'https://youtubetoolkit.com/status/2' }],
        },
      });
    }
    if (target.includes('/api/progress')) return jsonBody({ success: false, message: 'Download not available yet' });
    if (target.includes('/api/resolve')) {
      return jsonBody({ success: true, data: { download_url: 'https://cdn.test/resolved.mp4', file_name: 'r.mp4' } });
    }
    throw new Error(`route tak terduga: ${target}`);
  };

  const envelope = await youtubeToolkit('https://youtu.be/abc', { fetchImpl, pollIntervalMs: 0 });
  assert.equal(envelope.result.download_url, 'https://cdn.test/resolved.mp4');
  assert.ok(seen.some((url) => url.includes('/api/resolve')));
});
