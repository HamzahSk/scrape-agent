/**
 * Melolo (com.worldance.drama) — standalone scraper, ESM, tanpa Chromium.
 *
 * Endpoint berasal dari analisis trafik aplikasi Android Melolo 5.5.6
 * (`res/xml` di-patch + mitmproxy, lihat README). Base host:
 * `https://api.tmtreader.com`.
 *
 * Endpoint katalog/metadata tidak butuh tanda tangan:
 *
 *   GET  /i18n_novel/search/page/v1/           pencarian
 *   GET  /i18n_novel/search/suggest/v1/        saran kata kunci
 *   GET  /i18n_novel/bookmall/tab/v1/          tab + sel beranda
 *   GET  /i18n_novel/book/category/list/v1/    daftar kategori
 *   GET  /i18n_novel/ugc/comment/book/list/v1/ komentar
 *   POST /novel/player/video_detail/v1/        detail serial + daftar episode
 *   POST /novel/player/multi_video_detail/v1/  detail banyak serial
 *
 * Endpoint URL video (`/novel/player/video_model/v1/`) dijaga "shark risk
 * control" ByteDance. Request tanpa tanda tangan aplikasi, bahkan pemutaran
 * ulang request aplikasi yang identik, ditolak dari host. Jalur yang terbukti
 * bekerja: berikan `videoModel` (payload `video_model` hasil rekaman trafik
 * aplikasi) lalu scraper mengurai URL MP4 dan mengunduhnya.
 * Tanpa itu, aksi stream berhenti dengan kode `MELOLO_SIGNATURE_REQUIRED`.
 *
 * Pemakaian:
 *
 *   import melolo from './melolo-toolkit.js';
 *
 *   const cari = await melolo('billionaire');
 *   const detail = await melolo({ action: 'detail', seriesId: '7714910958103055365' });
 *   const stream = await melolo({ action: 'stream', seriesId, episode: 1, signedHeaders });
 *   await melolo({ action: 'download', seriesId, episode: 1, outputPath: 'out/ep1.mp4' });
 */
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SOURCE = 'melolo';
const API_BASE = 'https://api.tmtreader.com';
const APP_ID = '645713';
const APP_NAME = 'Melolo';
const APP_VERSION_CODE = '55619';
const APP_VERSION_NAME = '5.5.6';
const APP_USER_AGENT =
   'com.worldance.drama/55619 (Linux; U; Android 14; en; sdk_gphone64_x86_64; ' +
   'Build/UE1A.230829.050;tt-ok/4.12.0.2)';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;


const RISK_CONTROL_CODE = 300001;

export class MeloloError extends Error {
   /**
    * @param {string} message
    * @param {{ code?: string, status?: number|null, details?: unknown, cause?: unknown }} [options]
    */
   constructor(message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = 'MeloloError';
      this.code = options.code ?? 'MELOLO_ERROR';
      this.status = options.status ?? null;
      this.details = options.details ?? null;
   }
}

/* ------------------------------------------------------------------ */
/* Profil perangkat                                                    */
/* ------------------------------------------------------------------ */

function randomDigits(length) {
   const first = String(1 + Math.floor(Math.random() * 9));
   let rest = '';
   for (let index = 1; index < length; index += 1) rest += String(Math.floor(Math.random() * 10));
   return `${first}${rest}`;
}

function randomHex(bytes) {
   let out = '';
   for (let index = 0; index < bytes; index += 1) out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
   return out;
}

function randomUuid() {
   const hex = randomHex(16).split('');
   hex[12] = '4';
   const variant = (parseInt(hex[16], 16) & 0x3) | 0x8;
   hex[16] = variant.toString(16);
   const joined = hex.join('');
   return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20)}`;
}

/**
 * Identitas perangkat baru. Server menerima device_id/iid acak untuk endpoint
 * metadata, jadi tidak ada identitas perangkat asli yang disimpan di repo.
 */
export function createDevice(overrides = {}) {
   return {
      device_id: overrides.device_id ?? randomDigits(19),
      iid: overrides.iid ?? randomDigits(19),
      openudid: overrides.openudid ?? randomHex(8),
      cdid: overrides.cdid ?? randomUuid(),
      device_type: overrides.device_type ?? 'sdk_gphone64_x86_64',
      device_brand: overrides.device_brand ?? 'google',
      os_api: overrides.os_api ?? '34',
      os_version: overrides.os_version ?? '14',
      resolution: overrides.resolution ?? '1080*2209',
      dpi: overrides.dpi ?? '420',
      language: overrides.language ?? 'en',
      region: overrides.region ?? 'US',
   };
}

function deviceQuery(device) {
   return {
      iid: device.iid,
      device_id: device.device_id,
      openudid: device.openudid,
      cdid: device.cdid,
      ac: 'wifi',
      channel: 'gp',
      aid: APP_ID,
      app_name: APP_NAME,
      version_code: APP_VERSION_CODE,
      version_name: APP_VERSION_NAME,
      manifest_version_code: APP_VERSION_CODE,
      update_version_code: APP_VERSION_CODE,
      device_platform: 'android',
      os: 'android',
      ssmix: 'a',
      device_type: device.device_type,
      device_brand: device.device_brand,
      os_api: device.os_api,
      os_version: device.os_version,
      resolution: device.resolution,
      dpi: device.dpi,
      language: device.language,
      app_language: device.language,
      sys_language: device.language,
      user_language: device.language,
      ui_language: device.language,
      region: device.region,
      app_region: device.region,
      current_region: device.region,
      sys_region: device.region,
      carrier_region: device.region.toLowerCase(),
      carrier_region_v2: '310',
      mcc_mnc: '310260',
      prefer_gd: '1',
      time_zone: 'Etc/UTC',
      device_dpi: device.dpi,
   };
}

/* ------------------------------------------------------------------ */
/* Helper parse                                                        */
/* ------------------------------------------------------------------ */

function asText(value) {
   return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function asNumber(value, fallback = 0) {
   const number = Number(value);
   return Number.isFinite(number) ? number : fallback;
}

function decodeBase64Url(value) {
   if (typeof value !== 'string' || !value.trim()) return null;
   try {
      const text = Buffer.from(value.trim(), 'base64').toString('utf8');
      return /^https?:\/\//.test(text) ? text : null;
   } catch {
      return null;
   }
}

function parseJsonValue(value) {
   if (value && typeof value === 'object') return value;
   if (typeof value !== 'string' || !value.trim()) return null;
   try {
      return JSON.parse(value);
   } catch {
      return null;
   }
}

function absoluteId(value) {
   if (value == null) return null;
   const match = String(value).match(/\d{10,}/);
   return match ? match[0] : null;
}

function slugify(value, fallback = 'melolo') {
   const slug = asText(value)
      .normalize('NFKC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
   return slug || fallback;
}

/* ------------------------------------------------------------------ */
/* Normalisasi payload                                                 */
/* ------------------------------------------------------------------ */

/**
 * @param {Record<string, any>} book
 * @param {Record<string, any>} [context]
 */
export function normalizeBook(book, context = {}) {
   if (!book || typeof book !== 'object') return null;
   const id = absoluteId(book.book_id ?? book.series_id ?? book.id);
   if (!id) return null;

   const contentType = asNumber(book.content_type, 0);
   return {
      id,
      title: asText(book.book_name ?? book.series_title ?? book.title) || `Melolo ${id}`,
      // Serial drama punya content_type (1, 1004, ...); novel teks tidak punya.
      type: contentType > 0 ? 'drama' : 'novel',
      content_type: contentType || null,
      cover: asText(book.thumb_url ?? book.series_cover ?? book.cover) || null,
      author: asText(book.author) || null,
      abstract: asText(book.abstract ?? book.sub_abstract) || null,
      episode_count: asNumber(book.serial_count ?? book.episode_cnt ?? book.last_chapter_index, 0) || null,
      read_count: asNumber(book.read_count, 0) || null,
      genre: asText(context.genre) || null,
      category: asText(book.category_info) || null,
      cell_type: context.cell_type ?? null,
      show_type: context.show_type ?? null,
   };
}

/**
 * Ambil daftar buku unik dari payload `search/page`.
 *
 * @param {Record<string, any>} payload
 */
export function parseSearchPayload(payload) {
   const data = payload?.data ?? {};
   const items = [];
   const seen = new Set();

   for (const section of data.search_data ?? []) {
      const genre = asText(section?.name) || null;
      for (const book of section?.books ?? []) {
         const normalized = normalizeBook(book, {
            genre,
            cell_type: section?.cell_type,
            show_type: section?.show_type,
         });
         if (!normalized || seen.has(normalized.id)) continue;
         seen.add(normalized.id);
         items.push(normalized);
      }
   }

   return {
      query: asText(data.query_word),
      search_id: asText(data.search_id) || null,
      has_more: Boolean(data.has_more),
      next_offset: asNumber(data.next_offset, 0),
      indeed_empty: Boolean(data.indeed_empty),
      items,
   };
}

/**
 * Detail serial + episode dari `video_detail`.
 *
 * @param {Record<string, any>} payload
 */
export function parseVideoDetail(payload) {
   const data = payload?.data ?? {};
   const video = data.video_data;
   if (!video || typeof video !== 'object') {
      throw new MeloloError('Respons video_detail tidak berisi video_data.', {
         code: 'MELOLO_EMPTY_DETAIL',
         details: payload,
      });
   }

   const categories = (parseJsonValue(video.category_schema) ?? [])
      .map((entry) => ({ id: asNumber(entry?.category_id, 0), name: asText(entry?.name) }))
      .filter((entry) => entry.name);

   // series_id dikirim sebagai angka JSON yang kehilangan presisi di JavaScript;
   // series_id_str berisi id asli sebagai string.
   const seriesId = absoluteId(video.series_id_str) ?? absoluteId(typeof video.series_id === 'string' ? video.series_id : null);
   const episodes = (video.video_list ?? []).map((episode) => ({
      index: asNumber(episode.vid_index, 0),
      title: asText(episode.title) || `Episode ${asNumber(episode.vid_index, 0)}`,
      vid: asText(episode.vid) || null,
      duration_seconds: asNumber(episode.duration, 0) || null,
      cover: asText(episode.episode_cover ?? episode.cover) || null,
      content_type: asNumber(episode.content_type, 0) || null,
      locked: Boolean(episode.disable_play),
   }));

   return {
      id: seriesId,
      title: asText(video.series_title) || null,
      abstract: asText(video.series_intro) || null,
      cover: asText(video.series_cover) || null,
      episode_count: asNumber(video.episode_cnt, 0) || episodes.length,
      episode_right_text: asText(video.episode_right_text) || null,
      duration_seconds: asNumber(video.duration, 0) || null,
      status: asNumber(video.series_status, 0) || null,
      content_type: asNumber(video.content_type, 0) || null,
      play_count: asNumber(video.series_play_cnt, 0) || null,
      digg_count: asNumber(video.digg_cnt, 0) || null,
      follow_count: asNumber(video.followed_cnt, 0) || null,
      categories,
      tags: categories.map((entry) => entry.name),
      download: parseJsonValue(video.download_config),
      support_listen: Boolean(video.support_listen),
      lock: parseJsonValue(data.lock_data),
      episodes,
   };
}

/**
 * Urai `data.video_model` (string JSON berlapis) jadi daftar stream.
 *
 * @param {string|Record<string, any>} raw
 */
export function decodeVideoModel(raw) {
   let model = raw;
   if (typeof model === 'string') model = parseJsonValue(model);
   if (model && typeof model === 'object' && model.video_model != null && !model.video_list) {
      model = parseJsonValue(model.video_model) ?? model.video_model;
   }
   if (!model || typeof model !== 'object' || !model.video_list) {
      throw new MeloloError('Payload video_model tidak valid atau kosong.', {
         code: 'MELOLO_BAD_VIDEO_MODEL',
         details: raw,
      });
   }

   const streams = [];
   for (const [key, entry] of Object.entries(model.video_list)) {
      if (!entry || typeof entry !== 'object') continue;
      const url = decodeBase64Url(entry.main_url);
      if (!url) continue;
      const backupUrls = [];
      for (const backupKey of Object.keys(entry)) {
         if (!backupKey.startsWith('backup_url')) continue;
         const backup = decodeBase64Url(entry[backupKey]);
         if (backup) backupUrls.push(backup);
      }
      streams.push({
         key,
         definition: asText(entry.definition) || null,
         quality: asText(entry.quality) || null,
         format: asText(entry.vtype) || 'mp4',
         width: asNumber(entry.vwidth, 0) || null,
         height: asNumber(entry.vheight, 0) || null,
         bitrate: asNumber(entry.bitrate, 0) || null,
         size: asNumber(entry.size, 0) || null,
         codec: asText(entry.codec_type) || null,
         fps: asNumber(entry.fps, 0) || null,
         encrypted: Boolean(entry.encrypt && asText(entry.encrypt) !== '0'),
         url,
         backup_urls: backupUrls,
         url_expire: asNumber(entry.url_expire, 0) || null,
      });
   }

   streams.sort((left, right) => {
      const resolution = streamResolution(right) - streamResolution(left);
      if (resolution !== 0) return resolution;
      return (right.bitrate ?? 0) - (left.bitrate ?? 0);
   });

   return {
      video_id: asText(model.video_id) || null,
      duration_seconds: asNumber(model.video_duration, 0) || null,
      media_type: asText(model.media_type) || null,
      url_expire: asNumber(model.url_expire, 0) || null,
      poster: asText(model.poster_url) || null,
      fallback_api: asText(model.fallback_api) || null,
      key_seed: asText(model.key_seed) || null,
      status: asNumber(model.status, 0) || null,
      streams,
   };
}

/**
 * Resolusi nominal stream. Video drama Melolo vertikal, jadi sisi pendek
 * (720x1280) dipakai sebagai acuan label kualitas.
 *
 * @param {Record<string, any>} stream
 */
export function streamResolution(stream) {
   const width = asNumber(stream?.width, 0);
   const height = asNumber(stream?.height, 0);
   if (width > 0 && height > 0) return Math.min(width, height);
   return width || height;
}

/**
 * Pilih stream sesuai kualitas (`best`, `720p`, `480p`, ...).
 *
 * @param {Array<Record<string, any>>} streams
 * @param {string} [quality]
 */
export function selectStream(streams, quality = 'best') {
   if (!Array.isArray(streams) || streams.length === 0) return null;
   const wanted = asText(quality).trim().toLowerCase();
   if (!wanted || wanted === 'best' || wanted === 'auto') return streams[0];

   const short = wanted.replace(/p$/, '');
   const exact = streams.find((stream) => asText(stream.definition).toLowerCase() === `${short}p`);
   if (exact) return exact;

   const wantedSize = Number(short);
   if (Number.isFinite(wantedSize) && wantedSize > 0) {
      const under = streams.filter((stream) => streamResolution(stream) <= wantedSize);
      if (under.length > 0) return under[0];
   }
   return streams[0];
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

async function readJsonResponse(response, context) {
   const text = await response.text();
   if (!response.ok) {
      throw new MeloloError(`${context} gagal: HTTP ${response.status}.`, {
         code: 'MELOLO_HTTP_ERROR',
         status: response.status,
         details: text.slice(0, 500),
      });
   }
   try {
      return JSON.parse(text);
   } catch (error) {
      throw new MeloloError(`${context} membalas bukan JSON.`, {
         code: 'MELOLO_BAD_JSON',
         status: response.status,
         details: text.slice(0, 500),
         cause: error,
      });
   }
}

function apiMessage(payload) {
   return asText(payload?.message ?? payload?.BaseResp?.StatusMessage) || 'unknown error';
}

function ensureApiOk(payload, context) {
   if (payload && typeof payload === 'object' && asNumber(payload.code, 0) === 0) return payload;
   throw new MeloloError(`${context}: ${apiMessage(payload)}`, {
      code: 'MELOLO_API_ERROR',
      status: asNumber(payload?.code, 0) || null,
      details: payload,
   });
}

/* ------------------------------------------------------------------ */
/* Client                                                              */
/* ------------------------------------------------------------------ */

/**
 * @param {{
 *   device?: Record<string, string>,
 *   baseUrl?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   downloadTimeoutMs?: number,
 *   maxDownloadBytes?: number,
 *   headers?: Record<string, string>,
 * }} [options]
 */
export function createMeloloClient(options = {}) {
   const device = createDevice(options.device ?? {});
   const baseUrl = (options.baseUrl ?? API_BASE).replace(/\/+$/, '');
   const fetchImpl = options.fetchImpl ?? globalThis.fetch;
   const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
   const downloadTimeoutMs =
      Number(options.downloadTimeoutMs) > 0 ? Number(options.downloadTimeoutMs) : DEFAULT_DOWNLOAD_TIMEOUT_MS;
   const maxDownloadBytes =
      Number(options.maxDownloadBytes) > 0 ? Number(options.maxDownloadBytes) : DEFAULT_MAX_DOWNLOAD_BYTES;
   const extraHeaders = options.headers ?? {};

   if (typeof fetchImpl !== 'function') {
      throw new MeloloError('fetch tidak tersedia; pakai Node.js 22 atau berikan fetchImpl.', {
         code: 'MELOLO_NO_FETCH',
      });
   }

   /**
    * @param {string} endpoint
    * @param {{ method?: string, query?: Record<string, any>, body?: unknown, headers?: Record<string, string> }} [request]
    */
   async function callJson(endpoint, request = {}) {
      const method = request.method ?? 'GET';
      const params = new URLSearchParams();
      const merged = { ...deviceQuery(device), ...(request.query ?? {}) };
      for (const [key, value] of Object.entries(merged)) {
         if (value == null || value === '') continue;
         params.set(key, String(value));
      }
      params.set('_rticket', String(Date.now()));

      const headers = {
         'user-agent': APP_USER_AGENT,
         accept: 'application/json; charset=utf-8',
         ...extraHeaders,
         ...(request.headers ?? {}),
      };
      /** @type {RequestInit} */
      const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
      if (method !== 'GET' && request.body !== undefined) {
         headers['content-type'] = headers['content-type'] ?? 'application/json; charset=utf-8';
         init.body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
      }

      const url = `${baseUrl}${endpoint}?${params.toString()}`;
      let response;
      try {
         response = await fetchImpl(url, init);
      } catch (error) {
         throw new MeloloError(`Tidak bisa menghubungi ${endpoint}.`, {
            code: 'MELOLO_NETWORK_ERROR',
            details: String(error?.message ?? error),
            cause: error,
         });
      }
      return readJsonResponse(response, endpoint);
   }

   async function search(query, { offset = 0, limit = 10, searchSourceId } = {}) {
      const keyword = asText(query).trim();
      if (!keyword) {
         throw new MeloloError('Kata kunci pencarian kosong.', { code: 'MELOLO_BAD_INPUT' });
      }
      const payload = await callJson('/i18n_novel/search/page/v1/', {
         query: {
            query: keyword,
            offset,
            limit,
            search_source_id: searchSourceId ?? `clks###${Date.now()}`,
            IsFetchDebug: 'false',
            device_dpi: device.dpi,
         },
      });
      ensureApiOk(payload, 'Pencarian Melolo gagal');
      return parseSearchPayload(payload);
   }

   async function suggest(query) {
      const keyword = asText(query).trim();
      if (!keyword) throw new MeloloError('Kata kunci saran kosong.', { code: 'MELOLO_BAD_INPUT' });
      const payload = await callJson('/i18n_novel/search/suggest/v1/', {
         query: { query: keyword, device_dpi: device.dpi },
      });
      ensureApiOk(payload, 'Saran kata kunci Melolo gagal');
      const data = payload.data ?? {};
      const items = [];
      for (const item of data.suggest_items ?? []) {
         const name = asText(item?.name ?? item?.keyword).trim();
         if (name && !items.includes(name)) {
            items.push(name);
         }
      }
      return {
         query: keyword,
         query_key: asText(data.query_key) || null,
         items,
         related: (data.query_result ?? []).map((value) => asText(value)).filter(Boolean),
      };
   }

   async function tabs({ tabType = 0, bookCount = 8 } = {}) {
      const payload = await callJson('/i18n_novel/bookmall/tab/v1/', {
         query: {
            tab_type: tabType,
            book_count: bookCount,
            limit: 0,
            cell_card_offset: 0,
            last_tab_type: 0,
            max_abstract_len: 0,
            is_preload: 'false',
            client_req_reason: 'default',
            tab_scene: 3,
            device_dpi: device.dpi,
         },
      });
      ensureApiOk(payload, 'Tab beranda Melolo gagal');
      const data = payload.data ?? {};
      return {
         select_tab_scene: asNumber(data.select_tab_scene, 0) || null,
         select_tab_type: asNumber(data.select_tab_type, 0) || null,
         tabs: (data.book_tab_infos ?? []).map((tab) => ({
            title: asText(tab.tab_title) || null,
            english_name: asText(tab.english_name) || null,
            tab_type: asNumber(tab.tab_type, 0) || 0,
            tab_scene: asNumber(tab.tab_scene, 0) || 0,
            session_id: asText(tab.session_id) || null,
            has_more: Boolean(tab.has_more),
            cells: (tab.cells ?? []).map((cell) => ({
               id: asText(cell.id) || null,
               name: asText(cell.name) || null,
               cell_type: asText(cell.cell_type) || null,
               show_type: asText(cell.show_type) || null,
               next_offset: asNumber(cell.next_offset, 0),
               books: (cell.books ?? []).map((book) => normalizeBook(book)).filter(Boolean),
            })),
         })),
      };
   }

   async function categories() {
      const payload = await callJson('/i18n_novel/book/category/list/v1/', {
         query: { device_dpi: device.dpi },
      });
      ensureApiOk(payload, 'Daftar kategori Melolo gagal');
      return ((payload.data ?? {}).categories ?? []).map((entry) => ({
         id: asNumber(entry.id, 0) || null,
         name: asText(entry.name) || null,
         abstract: asText(entry.abstract) || null,
         book_number: asNumber(entry.book_number, 0) || 0,
         dim_type: asNumber(entry.dim_type, 0) || null,
      }));
   }

   async function series(seriesId) {
      const id = absoluteId(seriesId);
      if (!id) throw new MeloloError('seriesId tidak valid.', { code: 'MELOLO_BAD_INPUT' });
      const payload = await callJson('/novel/player/video_detail/v1/', {
         method: 'POST',
         body: {
            biz_param: { need_all_video_definition: false, source: 4, video_id_type: 1 },
            series_id: id,
         },
      });
      ensureApiOk(payload, 'Detail serial Melolo gagal');
      return parseVideoDetail(payload);
   }

   async function multiSeries(seriesIds) {
      const ids = (Array.isArray(seriesIds) ? seriesIds : [seriesIds]).map(absoluteId).filter(Boolean);
      if (ids.length === 0) throw new MeloloError('Daftar seriesId kosong.', { code: 'MELOLO_BAD_INPUT' });
      const payload = await callJson('/novel/player/multi_video_detail/v1/', {
         method: 'POST',
         body: {
            biz_param: { need_all_video_definition: false, source: 4, video_id_type: 1 },
            series_ids: ids,
         },
      });
      ensureApiOk(payload, 'Detail banyak serial Melolo gagal');
      const list = payload.data?.video_data_list ?? payload.data?.video_data ?? [];
      return (Array.isArray(list) ? list : [list]).map((entry) => {
         try {
            return parseVideoDetail({ data: { video_data: entry.video_data ?? entry } });
         } catch {
            return null;
         }
      }).filter(Boolean);
   }

   async function comments(seriesId, { offset = 0, limit = 20 } = {}) {
      const id = absoluteId(seriesId);
      if (!id) throw new MeloloError('seriesId tidak valid.', { code: 'MELOLO_BAD_INPUT' });
      const payload = await callJson('/i18n_novel/ugc/comment/book/list/v1/', {
         query: { book_id: id, offset, limit, device_dpi: device.dpi },
      });
      ensureApiOk(payload, 'Komentar Melolo gagal');
      const data = payload.data ?? {};
      return {
         total: asNumber(data.comment_cnt, 0),
         has_more: Boolean(data.has_more),
         next_offset: asNumber(data.next_offset, 0),
         items: (data.comments ?? []).map((entry) => ({
            id: asText(entry.comment_id ?? entry.id) || null,
            user: asText(entry.user_name ?? entry.nickname) || null,
            text: asText(entry.content ?? entry.text) || null,
            likes: asNumber(entry.digg_count ?? entry.like_count, 0),
            created_at: asNumber(entry.create_time, 0) || null,
         })),
      };
   }

   /**
    * URL video bertanda tangan. Tanpa `signedHeaders` server membalas
    * 300001 "shark risk control error".
    */
   async function videoModel(vid, signedHeaders = {}) {
      const videoId = asText(vid).trim();
      if (!videoId) throw new MeloloError('vid episode kosong.', { code: 'MELOLO_BAD_INPUT' });
      const payload = await callJson('/novel/player/video_model/v1/', {
         method: 'POST',
         headers: signedHeaders,
         body: {
            video_id: videoId,
            biz_param: {
               device_level: 3,
               need_all_video_definition: true,
               source: 4,
               video_id_type: 0,
               video_platform: 3,
            },
            content_type: 1,
         },
      });

      const code = asNumber(payload?.code, 0);
      if (code === RISK_CONTROL_CODE) {
         throw new MeloloError(
            'Endpoint video_model menolak request dari host (shark risk control). ' +
               'Berikan payload videoModel hasil rekaman trafik aplikasi; header sesi saja tidak cukup.',
            {
               code: 'MELOLO_SIGNATURE_REQUIRED',
               status: code,
               details: payload,
            },
         );
      }
      ensureApiOk(payload, 'URL video Melolo gagal');
      return decodeVideoModel(payload.data?.video_model);
   }

   /**
    * @param {{ vid?: string, seriesId?: string, episode?: number, quality?: string,
    *   signedHeaders?: Record<string, string>, videoModel?: string|Record<string, any> }} input
    */
   async function resolveStream(input = {}) {
      let model = null;
      let vid = asText(input.vid).trim() || null;
      let episode = null;

      if (input.videoModel) {
         model = decodeVideoModel(input.videoModel);
      } else {
         if (!vid && input.seriesId) {
            const detail = await series(input.seriesId);
            const wanted = Math.max(1, asNumber(input.episode, 1));
            episode = detail.episodes.find((entry) => entry.index === wanted) ?? detail.episodes[wanted - 1] ?? null;
            if (!episode?.vid) {
               throw new MeloloError(`Episode ${wanted} tidak ditemukan pada serial ${detail.id}.`, {
                  code: 'MELOLO_EPISODE_NOT_FOUND',
                  details: { series_id: detail.id, episode_count: detail.episodes.length },
               });
            }
            vid = episode.vid;
            input = { ...input, series: detail };
         }
         if (!vid) throw new MeloloError('Sebutkan vid atau seriesId.', { code: 'MELOLO_BAD_INPUT' });
         model = await videoModel(vid, input.signedHeaders ?? {});
      }

      const stream = selectStream(model.streams, input.quality);
      if (!stream) {
         throw new MeloloError('Tidak ada URL video yang bisa dipakai di video_model.', {
            code: 'MELOLO_NO_STREAM',
            details: model,
         });
      }
      return {
         vid,
         series: input.series ?? null,
         episode,
         duration_seconds: model.duration_seconds,
         poster: model.poster,
         url_expire: model.url_expire,
         fallback_api: model.fallback_api,
         key_seed: model.key_seed,
         streams: model.streams,
         stream,
      };
   }

   async function probeMedia(url) {
      const response = await fetchImpl(url, {
         method: 'GET',
         headers: { range: 'bytes=0-1023', 'user-agent': APP_USER_AGENT },
         signal: AbortSignal.timeout(timeoutMs),
      });
      const buffer = Buffer.from(await response.arrayBuffer());
      const sample = buffer.subarray(0, 12).toString('latin1');
      const contentType = asText(response.headers.get('content-type')).toLowerCase();
      const contentRange = asText(response.headers.get('content-range'));
      const total = contentRange.includes('/') ? Number(contentRange.split('/').pop()) : null;
      return {
         status: response.status,
         url,
         content_type: contentType || null,
         content_length: Number.isFinite(total) && total > 0 ? total : asNumber(response.headers.get('content-length'), 0) || null,
         accepts_ranges: asText(response.headers.get('accept-ranges')).toLowerCase() === 'bytes' || contentRange.startsWith('bytes'),
         is_mp4: sample.includes('ftyp') || contentType.includes('video/mp4'),
         sample: buffer.subarray(0, 12).toString('hex'),
      };
   }

   async function download(url, outputPath, { maxBytes, timeoutMs: overrideTimeout } = {}) {
      const limit = Number(maxBytes) > 0 ? Number(maxBytes) : maxDownloadBytes;
      const timeout = Number(overrideTimeout) > 0 ? Number(overrideTimeout) : downloadTimeoutMs;
      const absolute = path.resolve(outputPath);
      await mkdir(path.dirname(absolute), { recursive: true });

      const response = await fetchImpl(url, {
         headers: { 'user-agent': APP_USER_AGENT, accept: 'video/mp4,application/octet-stream;q=0.9,*/*;q=0.5' },
         signal: AbortSignal.timeout(timeout),
      });
      const contentType = asText(response.headers.get('content-type')).toLowerCase();
      if (!response.ok || !response.body || contentType.includes('text/html')) {
         await response.body?.cancel();
         throw new MeloloError(`URL media membalas HTTP ${response.status} (${contentType || 'unknown'}).`, {
            code: 'MELOLO_MEDIA_ERROR',
            status: response.status,
            details: url,
         });
      }

      let written = 0;
      const file = await open(absolute, 'wx');
      try {
         await pipeline(
            Readable.fromWeb(response.body),
            new Transform({
               transform(chunk, _encoding, callback) {
                  written += chunk.length;
                  if (written > limit) {
                     callback(new MeloloError(`Unduhan melebihi batas ${limit} byte.`, { code: 'MELOLO_TOO_LARGE' }));
                     return;
                  }
                  callback(null, chunk);
               },
            }),
            file.createWriteStream(),
         );
      } catch (error) {
         await rm(absolute, { force: true });
         throw error;
      } finally {
         await file.close().catch(() => {});
      }

      return { path: absolute, bytes: written, content_type: contentType || null };
   }

   return {
      device,
      baseUrl,
      search,
      suggest,
      tabs,
      categories,
      series,
      multiSeries,
      comments,
      videoModel,
      resolveStream,
      probeMedia,
      download,
   };
}

/* ------------------------------------------------------------------ */
/* Rekomendasi berbasis tag                                            */
/* ------------------------------------------------------------------ */

async function recommendations(client, seriesId, { limit = 6 } = {}) {
   const detail = await client.series(seriesId);
   const tags = (detail.tags ?? []).slice(0, 3);
   const items = [];
   const seen = new Set([detail.id]);

   for (const tag of tags) {
      if (items.length >= limit) break;
      let result;
      try {
         result = await client.search(tag, { limit: limit + 1 });
      } catch {
         continue;
      }
      for (const item of result.items) {
         if (items.length >= limit) break;
         if (item.type !== 'drama' || seen.has(item.id)) continue;
         seen.add(item.id);
         items.push({ ...item, matched_tag: tag });
      }
   }

   return { series: detail, tags, items };
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

function normalizeInput(input) {
   if (typeof input === 'string') {
      const text = input.trim();
      if (/^\d{10,}$/.test(text)) return { action: 'detail', seriesId: text };
      return { action: 'search', query: text };
   }
   if (input && typeof input === 'object') {
      const target = { ...input };
      if (!target.action) {
         if (target.seriesId ?? target.series_id ?? target.bookId ?? target.id) target.action = 'detail';
         else if (target.query ?? target.q) target.action = 'search';
      }
      target.seriesId = absoluteId(target.seriesId ?? target.series_id ?? target.bookId ?? target.id) ?? null;
      target.query = asText(target.query ?? target.q).trim() || null;
      target.vid = asText(target.vid ?? target.videoId).trim() || null;
      return target;
   }
   throw new MeloloError('Input Melolo kosong. Beri kata kunci atau seriesId.', { code: 'MELOLO_BAD_INPUT' });
}

/**
 * @param {string|Record<string, any>} input
 * @param {Record<string, any>} [options]
 */
export async function meloloToolkit(input, options = {}) {
   const target = normalizeInput(input);
   const action = asText(target.action || 'search').trim().toLowerCase();
   const client = createMeloloClient(options);

   if (action === 'search') {
      const result = await client.search(target.query, {
         offset: asNumber(target.offset, 0),
         limit: asNumber(target.limit ?? options.limit, 10) || 10,
      });
      return {
         status: 200,
         success: true,
         message: `Pencarian Melolo untuk "${result.query}" berhasil`,
         source: SOURCE,
         result,
      };
   }

   if (action === 'suggest') {
      const result = await client.suggest(target.query);
      return {
         status: 200,
         success: true,
         message: 'Saran kata kunci Melolo berhasil diambil',
         source: SOURCE,
         result,
      };
   }

   if (action === 'tabs' || action === 'home') {
      const result = await client.tabs({ tabType: asNumber(target.tabType, 0), bookCount: asNumber(target.limit, 8) || 8 });
      return {
         status: 200,
         success: true,
         message: 'Tab beranda Melolo berhasil diambil',
         source: SOURCE,
         result,
      };
   }

   if (action === 'categories') {
      const categories = await client.categories();
      return {
         status: 200,
         success: true,
         message: 'Daftar kategori Melolo berhasil diambil',
         source: SOURCE,
         result: { categories },
      };
   }

   if (action === 'comments') {
      if (!target.seriesId) throw new MeloloError('Sertakan seriesId untuk komentar.', { code: 'MELOLO_BAD_INPUT' });
      const result = await client.comments(target.seriesId, {
         offset: asNumber(target.offset, 0),
         limit: asNumber(target.limit, 20) || 20,
      });
      return {
         status: 200,
         success: true,
         message: 'Komentar serial Melolo berhasil diambil',
         source: SOURCE,
         result: { series_id: target.seriesId, ...result },
      };
   }

   if (action === 'recommendations' || action === 'related') {
      if (!target.seriesId) throw new MeloloError('Sertakan seriesId untuk rekomendasi.', { code: 'MELOLO_BAD_INPUT' });
      const result = await recommendations(client, target.seriesId, { limit: asNumber(target.limit, 6) || 6 });
      return {
         status: 200,
         success: true,
         message: 'Rekomendasi Melolo berhasil diambil dari tag serial',
         source: SOURCE,
         result,
      };
   }

   if (action === 'detail' || action === 'series' || action === 'episodes') {
      if (!target.seriesId) throw new MeloloError('Sertakan seriesId (book_id) Melolo.', { code: 'MELOLO_BAD_INPUT' });
      const series = await client.series(target.seriesId);
      return {
         status: 200,
         success: true,
         message: `Detail serial "${series.title ?? series.id}" berhasil diambil`,
         source: SOURCE,
         result: { series, episodes: series.episodes },
      };
   }

   if (action === 'stream' || action === 'download') {
      const resolved = await client.resolveStream({
         vid: target.vid,
         seriesId: target.seriesId,
         episode: asNumber(target.episode, 1) || 1,
         quality: target.quality ?? options.quality,
         signedHeaders: target.signedHeaders ?? options.signedHeaders,
         videoModel: target.videoModel ?? options.videoModel,
      });
      const streamUrl = resolved.stream.url;
      const result = {
         series_id: resolved.series?.id ?? target.seriesId,
         series_title: resolved.series?.title ?? null,
         episode: resolved.episode,
         vid: resolved.vid,
         quality: resolved.stream.definition,
         format: resolved.stream.format,
         width: resolved.stream.width,
         height: resolved.stream.height,
         bitrate: resolved.stream.bitrate,
         size: resolved.stream.size,
         url_expire: resolved.url_expire,
         stream_url: streamUrl,
         backup_urls: resolved.stream.backup_urls,
         streams: resolved.streams,
      };

      if (action === 'stream') {
         result.media = await client.probeMedia(streamUrl).catch((error) => ({ error: String(error?.message ?? error) }));
         return {
            status: 200,
            success: true,
            message: 'URL streaming Melolo berhasil diambil',
            source: SOURCE,
            result,
         };
      }

      const outputPath = target.outputPath ?? options.outputPath ?? options.downloadPath;
      if (!outputPath) {
         throw new MeloloError('Sertakan outputPath untuk mengunduh.', { code: 'MELOLO_BAD_INPUT' });
      }
      const fallbackName = `${slugify(resolved.series?.title ?? resolved.vid)}-ep${resolved.episode?.index ?? resolved.vid}.mp4`;
      const isDirectory = /[\\/]$/.test(String(outputPath));
      const filePath = isDirectory || !path.extname(String(outputPath)) ? path.join(String(outputPath), fallbackName) : String(outputPath);
      const file = await client.download(streamUrl, filePath, {
         maxBytes: target.maxDownloadBytes ?? options.maxDownloadBytes,
         timeoutMs: target.downloadTimeoutMs ?? options.downloadTimeoutMs,
      });
      result.file = file;
      return {
         status: 200,
         success: true,
         message: `Episode Melolo tersimpan di ${file.path}`,
         source: SOURCE,
         result,
      };
   }

   throw new MeloloError(`Aksi Melolo tidak dikenal: ${action}`, { code: 'MELOLO_BAD_ACTION' });
}

export const melolo = meloloToolkit;
export { recommendations };
export default meloloToolkit;
