import assert from 'node:assert/strict';
import test from 'node:test';

import meloloToolkit, {
   MeloloError,
   createDevice,
   decodeVideoModel,
   normalizeBook,
   parseSearchPayload,
   parseVideoDetail,
   selectStream,
} from '../scrapers/melolo-toolkit.js';
import melolo from '../src/sites/melolo.js';

const SEARCH_PAYLOAD = {
   code: 0,
   data: {
      query_word: 'billionaire',
      search_id: 'search-1',
      has_more: true,
      next_offset: 10,
      indeed_empty: false,
      search_data: [
         {
            name: 'Tycoon',
            cell_type: '15',
            show_type: '306',
            books: [
               {
                  book_id: '7686072073415822389',
                  book_name: 'Heir to a Digital Empire after Divorce',
                  content_type: 1,
                  thumb_url: 'https://cdn.test/1.heic',
                  author: 'Author A',
                  read_count: '4200',
               },
               {
                  book_id: '1762500054587728337',
                  book_name: 'Billionaire',
                  content_type: null,
                  abstract: 'Novel teks',
               },
            ],
         },
      ],
   },
};

const VIDEO_DETAIL_PAYLOAD = {
   code: 0,
   data: {
      lock_data: { lock_threshold_order: 0 },
      video_data: {
         series_id: '7714910958103055365',
         series_title: 'The Homeless Man I Took In Was a Billionaire CEO',
         series_intro: 'Clara is framed and imprisoned.',
         series_cover: 'https://cdn.test/cover.heic',
         episode_cnt: '2',
         episode_right_text: 'Total 2 episodes',
         duration: '240',
         series_status: 1,
         content_type: 1004,
         series_play_cnt: '3100000',
         digg_cnt: '12',
         followed_cnt: '4',
         category_schema: '[{"category_id":745,"name":"Hidden Identity"},{"category_id":12,"name":"Romance"}]',
         download_config: '{"can_download":true}',
         support_listen: true,
         video_list: [
            {
               vid: '7714911029154548789',
               vid_index: 1,
               title: 'Episode 1',
               duration: 120,
               episode_cover: 'https://cdn.test/ep1.heic',
               content_type: 1004,
               disable_play: false,
            },
            {
               vid: '7714911029154548790',
               vid_index: 2,
               title: 'Episode 2',
               duration: 120,
               episode_cover: 'https://cdn.test/ep2.heic',
               content_type: 1004,
               disable_play: true,
            },
         ],
      },
   },
};

function base64(value) {
   return Buffer.from(value, 'utf8').toString('base64');
}

const VIDEO_MODEL = {
   status: 10,
   message: 'success',
   video_id: 'f6b0c7d8e9a1',
   video_duration: 115.056,
   url_expire: 1797119248,
   poster_url: 'https://cdn.test/poster.jpg',
   fallback_api: 'https://vod-urls-mya.byteintlapi.com/fallback?key=1',
   key_seed: 'seed-value',
   video_list: {
      video_1: {
         definition: '360p',
         quality: 'normal',
         vtype: 'mp4',
         vwidth: 360,
         vheight: 640,
         bitrate: '300000',
         size: '1000',
         main_url: base64('https://cdn.test/360.mp4'),
         encrypt: '0',
         url_expire: 1797119248,
      },
      video_3: {
         definition: '720p',
         quality: 'normal',
         vtype: 'mp4',
         vwidth: 720,
         vheight: 1280,
         bitrate: '900000',
         size: '6000',
         main_url: base64('https://cdn.test/720.mp4'),
         backup_url_1: base64('https://cdn.test/720-backup.mp4'),
         encrypt: '0',
         url_expire: 1797119248,
      },
   },
};

function jsonResponse(payload, status = 200) {
   return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
   });
}

function mediaResponse() {
   return new Response(Buffer.from('0000001c6674797069736f6d', 'hex'), {
      status: 206,
      headers: {
         'content-type': 'video/mp4',
         'content-range': 'bytes 0-11/6000',
         'accept-ranges': 'bytes',
      },
   });
}

test('parseSearchPayload membaca buku drama dan novel', () => {
   const parsed = parseSearchPayload(SEARCH_PAYLOAD);
   assert.equal(parsed.query, 'billionaire');
   assert.equal(parsed.items.length, 2);
   assert.equal(parsed.has_more, true);
   assert.equal(parsed.next_offset, 10);
   assert.deepEqual(
      parsed.items.map((item) => [item.id, item.type, item.genre]),
      [
         ['7686072073415822389', 'drama', 'Tycoon'],
         ['1762500054587728337', 'novel', 'Tycoon'],
      ],
   );
});

test('normalizeBook menolak buku tanpa id', () => {
   assert.equal(normalizeBook({ book_name: 'tanpa id' }), null);
   assert.equal(normalizeBook(null), null);
});

test('parseVideoDetail membaca metadata serial dan episode', () => {
   const series = parseVideoDetail(VIDEO_DETAIL_PAYLOAD);
   assert.equal(series.id, '7714910958103055365');
   assert.equal(series.episode_count, 2);
   assert.deepEqual(series.tags, ['Hidden Identity', 'Romance']);
   assert.equal(series.episodes.length, 2);
   assert.equal(series.episodes[0].vid, '7714911029154548789');
   assert.equal(series.episodes[0].duration_seconds, 120);
   assert.equal(series.episodes[1].locked, true);
});

test('decodeVideoModel mengubah main_url base64 dan mengurutkan kualitas', () => {
   const decoded = decodeVideoModel(JSON.stringify(VIDEO_MODEL));
   assert.equal(decoded.streams.length, 2);
   assert.equal(decoded.streams[0].definition, '720p');
   assert.equal(decoded.streams[0].url, 'https://cdn.test/720.mp4');
   assert.deepEqual(decoded.streams[0].backup_urls, ['https://cdn.test/720-backup.mp4']);
   assert.equal(decoded.streams[1].definition, '360p');
   assert.equal(decoded.duration_seconds, 115.056);
   assert.equal(decoded.key_seed, 'seed-value');
});

test('decodeVideoModel menolak payload kosong', () => {
   assert.throws(() => decodeVideoModel('{"status":0}'), (error) => error.code === 'MELOLO_BAD_VIDEO_MODEL');
});

test('selectStream memilih kualitas yang diminta', () => {
   const { streams } = decodeVideoModel(VIDEO_MODEL);
   assert.equal(selectStream(streams, 'best').definition, '720p');
   assert.equal(selectStream(streams, '360p').definition, '360p');
   assert.equal(selectStream(streams, '480p').definition, '360p');
   assert.equal(selectStream([], '720p'), null);
});

test('pencarian memakai endpoint search/page dan mengirim kata kunci', async () => {
   const urls = [];
   const result = await meloloToolkit('billionaire', {
      limit: 5,
      fetchImpl: async (url) => {
         urls.push(String(url));
         return jsonResponse(SEARCH_PAYLOAD);
      },
   });

   assert.equal(result.success, true);
   assert.equal(result.source, 'melolo');
   assert.equal(result.result.items.length, 2);
   assert.equal(urls.length, 1);
   assert.match(urls[0], /\/i18n_novel\/search\/page\/v1\//);
   assert.match(urls[0], /query=billionaire/);
   assert.match(urls[0], /limit=5/);
});

test('detail serial memakai POST video_detail', async () => {
   const requests = [];
   const result = await meloloToolkit(
      { action: 'detail', seriesId: '7714910958103055365' },
      {
         fetchImpl: async (url, init) => {
            requests.push({ url: String(url), init });
            return jsonResponse(VIDEO_DETAIL_PAYLOAD);
         },
      },
   );

   assert.equal(result.result.series.title.startsWith('The Homeless Man'), true);
   assert.equal(result.result.episodes.length, 2);
   assert.equal(requests[0].init.method, 'POST');
   assert.match(String(requests[0].init.body), /"series_id":"7714910958103055365"/);
});

test('stream tanpa tanda tangan memberi kode MELOLO_SIGNATURE_REQUIRED', async () => {
   await assert.rejects(
      meloloToolkit(
         { action: 'stream', vid: '7714911029154548789' },
         {
            fetchImpl: async () =>
               jsonResponse({
                  code: 300001,
                  BaseResp: { StatusCode: 300001, StatusMessage: 'shark risk control error' },
                  message: 'shark risk control error',
               }),
         },
      ),
      (error) => error instanceof MeloloError && error.code === 'MELOLO_SIGNATURE_REQUIRED',
   );
});

test('stream dengan payload video_model memakai ulang URL CDN', async () => {
   const result = await meloloToolkit(
      { action: 'stream', videoModel: VIDEO_MODEL, quality: '720p' },
      { fetchImpl: async () => mediaResponse() },
   );

   assert.equal(result.success, true);
   assert.equal(result.result.quality, '720p');
   assert.equal(result.result.stream_url, 'https://cdn.test/720.mp4');
   assert.equal(result.result.media.is_mp4, true);
   assert.equal(result.result.media.status, 206);
});

test('resolveStream memakai episode dari detail serial', async () => {
   const seen = [];
   const result = await meloloToolkit(
      { action: 'stream', seriesId: '7714910958103055365', episode: 2 },
      {
         fetchImpl: async (url, init) => {
            seen.push(String(url));
            if (String(url).includes('/video_detail/')) return jsonResponse(VIDEO_DETAIL_PAYLOAD);
            return jsonResponse({
               code: 300001,
               message: 'shark risk control error',
            });
         },
      },
   ).catch((error) => error);

   assert.ok(result instanceof MeloloError);
   assert.equal(result.code, 'MELOLO_SIGNATURE_REQUIRED');
   assert.match(seen[0], /video_detail/);
   assert.match(seen[1], /video_model/);
});

test('adapter melolo meneruskan aksi detail', async () => {
   const payload = await melolo.run({
      input: '7714910958103055365',
      options: { action: 'detail' },
      fetchImpl: async () => jsonResponse(VIDEO_DETAIL_PAYLOAD),
   });

   assert.equal(payload.success, true);
   assert.equal(payload.result.series.id, '7714910958103055365');
});

test('adapter melolo menolak signed-headers yang bukan JSON', async () => {
   await assert.rejects(
      melolo.run({ input: 'billionaire', options: { action: 'search', 'signed-headers': 'bukan-json' } }),
      (error) => error.code === 'MELOLO_BAD_SIGNED_HEADERS',
   );
});

test('createDevice membuat identitas acak yang bisa ditimpa', () => {
   const device = createDevice({ device_id: '1234567890123456789' });
   assert.equal(device.device_id, '1234567890123456789');
   assert.match(device.iid, /^\d{19}$/);
   assert.match(device.cdid, /^[0-9a-f-]{36}$/);
});
