/**
 * SnapTik TikTok downloader — standalone, ESM, tanpa Chromium.
 *
 * Scraper ini hanya memakai API publik yang dipanggil halaman SnapTik:
 *
 *   POST https://snaptik.fi/api/tiktok
 *   {"url":"https://vt.tiktok.com/..."}
 *
 * Respons API berisi metadata video dan tautan unduhan sementara dari
 * f2.snaptik.fit. File dapat langsung diunduh memakai fetch + stream Node.
 *
 * Pemakaian:
 *
 *   import snaptikToolkit from './snaptik-toolkit.js';
 *
 *   const hasil = await snaptikToolkit('https://vt.tiktok.com/ZSs7YHBNJ/', {
 *      format: 'video', // auto | video | audio | no_watermark_hd | ...
 *   });
 *
 *   await snaptikToolkit('https://vt.tiktok.com/ZSs7YHBNJ/', {
 *      format: 'audio',
 *      outputPath: 'out/tiktok.mp3',
 *   });
 */
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SITE_URL = 'https://snaptik.fi';
const TOOL_URL = `${SITE_URL}/id/download-tiktok-video`;
const API_URL = `${SITE_URL}/api/tiktok`;
const USER_AGENT =
   'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
   'Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 50_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522]);

const DOWNLOAD_KEYS = ['no_watermark_hd', 'no_watermark', 'watermark_hd', 'watermark', 'mp3', 'slideshow', 'zip'];

const FORMAT_META = Object.freeze({
   no_watermark_hd: {
      label: 'Video HD tanpa watermark',
      quality: 'hd',
      slug: 'no-watermark-hd',
      ext: 'mp4',
      content_type: 'video/mp4',
   },
   no_watermark: {
      label: 'Video tanpa watermark',
      quality: 'sd',
      slug: 'no-watermark',
      ext: 'mp4',
      content_type: 'video/mp4',
   },
   watermark_hd: {
      label: 'Video HD dengan watermark',
      quality: 'hd',
      slug: 'watermark-hd',
      ext: 'mp4',
      content_type: 'video/mp4',
   },
   watermark: {
      label: 'Video dengan watermark',
      quality: 'sd',
      slug: 'watermark',
      ext: 'mp4',
      content_type: 'video/mp4',
   },
   mp3: {
      label: 'Audio MP3',
      quality: 'audio',
      slug: 'audio',
      ext: 'mp3',
      content_type: 'audio/mpeg',
   },
   slideshow: {
      label: 'Slideshow video',
      quality: 'hd',
      slug: 'slideshow',
      ext: 'mp4',
      content_type: 'video/mp4',
   },
   zip: {
      label: 'Foto slideshow (ZIP)',
      quality: 'original',
      slug: 'photos',
      ext: 'zip',
      content_type: 'application/zip',
   },
   photo: {
      label: 'Foto tanpa watermark',
      quality: 'original',
      slug: 'photo',
      ext: 'jpg',
      content_type: 'image/jpeg',
   },
});

export class SnaptikError extends Error {
   /**
    * @param {string} message
    * @param {{ code?: string, status?: number|null, details?: unknown, cause?: unknown }} [options]
    */
   constructor(message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = 'SnaptikError';
      this.code = options.code ?? 'SNAPTIK_FAILED';
      this.status = options.status ?? null;
      this.details = options.details ?? null;
   }

   toJSON() {
      return { name: this.name, code: this.code, status: this.status, message: this.message };
   }
}

function cleanTrailingPunctuation(value) {
   return value.replace(/[)\]}>.,;:!?'"`]+$/, '');
}

/**
 * Terima URL TikTok pendek maupun panjang, termasuk bila URL ditempel di
 * tengah teks lain (misalnya teks share dari aplikasi TikTok).
 *
 * @param {unknown} value
 * @returns {string} URL ternormalisasi
 */
export function validateTiktokUrl(value) {
   const text = String(value ?? '').trim();
   if (!text) {
      throw new SnaptikError('URL TikTok tidak boleh kosong', { code: 'SNAPTIK_BAD_INPUT' });
   }

   const embedded = text.match(/https?:\/\/[^\s<>"']+/i);
   let candidate = embedded ? cleanTrailingPunctuation(embedded[0]) : cleanTrailingPunctuation(text);
   if (!/^[a-z][a-z\d+.-]*:\/\//i.test(candidate)) {
      if (/^(?:[a-z\d-]+\.)+(?:tiktokv?\.com|tt\.site)(?:\/|$)/i.test(candidate)) {
         candidate = `https://${candidate}`;
      }
   }

   let url;
   try {
      url = new URL(candidate);
   } catch {
      throw new SnaptikError('URL TikTok tidak valid', { code: 'SNAPTIK_BAD_INPUT' });
   }

   const host = url.hostname.toLowerCase().replace(/\.$/, '');
   const validHost =
      host === 'tiktok.com' ||
      host.endsWith('.tiktok.com') ||
      host === 'tiktokv.com' ||
      host.endsWith('.tiktokv.com') ||
      host === 'tt.site' ||
      host.endsWith('.tt.site');

   if (!['http:', 'https:'].includes(url.protocol) || !validHost) {
      throw new SnaptikError('URL harus mengarah ke TikTok (tiktok.com/tiktokv.com/tt.site)', {
         code: 'SNAPTIK_BAD_INPUT',
      });
   }
   return url.href;
}

/**
 * @param {string} value
 * @returns {string|null}
 */
export function extractVideoId(value) {
   const text = String(value ?? '');
   const match = text.match(/\/(?:video|photo|note|gallery|slides)\/(\d{15,25})/i) || text.match(/[?&](?:aweme_id|item_id|video_id)=(\d{15,25})/i);
   return match?.[1] ?? null;
}

/**
 * Normalisasi kualitas/format yang diterima CLI maupun API.
 *
 * @param {unknown} value
 * @returns {'auto'|'video'|'audio'|'no_watermark_hd'|'no_watermark'|'watermark_hd'|'watermark'|'slideshow'|'zip'|'photo'}
 */
export function normalizeFormat(value = 'auto') {
   const normalized = String(value ?? 'auto')
      .trim()
      .toLowerCase()
      .replace(/\.(?:mp4|mp3|zip|jpe?g)$/i, '')
      .replace(/[\s-]+/g, '_');
   const aliases = {
      auto: 'auto',
      best: 'auto',
      default: 'auto',
      video: 'video',
      vidio: 'video',
      mp4: 'video',
      audio: 'audio',
      music: 'audio',
      mp3: 'audio',
      hd: 'no_watermark_hd',
      no_watermark_hd: 'no_watermark_hd',
      nowatermarkhd: 'no_watermark_hd',
      no_watermark: 'no_watermark',
      nowatermark: 'no_watermark',
      watermark_hd: 'watermark_hd',
      watermark: 'watermark',
      slideshow: 'slideshow',
      photo_slideshow: 'slideshow',
      zip: 'zip',
      photos: 'zip',
      photo: 'photo',
   };
   const format = aliases[normalized];
   if (!format) {
      throw new SnaptikError(`Format tidak didukung: ${value}`, {
         code: 'SNAPTIK_BAD_INPUT',
         details: { supported: Object.keys(aliases) },
      });
   }
   return format;
}

function normalizeLink(value) {
   if (typeof value === 'string') {
      const url = value.trim();
      return /^https?:\/\//i.test(url) ? url : null;
   }
   if (Array.isArray(value)) {
      const links = value.map(normalizeLink).filter(Boolean);
      return links.length > 0 ? links : null;
   }
   if (value && typeof value === 'object' && typeof value.url === 'string') {
      return normalizeLink(value.url);
   }
   return null;
}

function firstUrl(value) {
   if (Array.isArray(value)) return value.find((item) => typeof item === 'string') ?? null;
   return typeof value === 'string' ? value : null;
}

function hasStringLink(value) {
   return typeof value === 'string' && value.length > 0;
}

/**
 * @param {Record<string, unknown>} data
 * @returns {Record<string, string|string[]>}
 */
export function collectDownloadLinks(data) {
   const raw = data?.download_link && typeof data.download_link === 'object' ? data.download_link : {};
   const links = {};

   for (const key of ['no_watermark_hd', 'no_watermark', 'watermark_hd', 'watermark', 'mp3']) {
      const value = normalizeLink(raw[key]);
      if (value) links[key] = value;
   }

   if (!links.mp3) {
      const audio = data?.audio;
      const audioUrl =
         typeof audio === 'string'
            ? audio
            : audio && typeof audio === 'object'
              ? audio.play_url || audio.url || audio.src || audio.download_url
              : null;
      const normalizedAudio = normalizeLink(audioUrl);
      if (normalizedAudio) links.mp3 = normalizedAudio;
   }

   const slideshow = normalizeLink(raw.slideshow || data?.download_slideshow_link || data?.slideshow_link);
   if (slideshow) links.slideshow = slideshow;

   const zip = normalizeLink(data?.download_zip_link || raw.zip);
   if (zip) links.zip = zip;

   return links;
}

/**
 * @param {Record<string, string|string[]>} links
 * @param {unknown} format
 * @returns {{ key: string, url: string, urls: string[], multiple: boolean }}
 */
export function chooseDownload(links, format = 'auto') {
   const normalized = normalizeFormat(format);
   let key = null;

   if (normalized === 'auto') {
      key =
         ['no_watermark_hd', 'no_watermark', 'watermark_hd', 'watermark'].find((item) => hasStringLink(links[item])) ||
         ['slideshow', 'zip', 'mp3'].find((item) => hasStringLink(links[item])) ||
         (Array.isArray(links.no_watermark) && links.no_watermark.length > 0 ? 'no_watermark' : null);
   } else if (normalized === 'video') {
      key = ['no_watermark_hd', 'no_watermark', 'watermark_hd', 'watermark'].find((item) => hasStringLink(links[item])) || null;
   } else if (normalized === 'audio') {
      key = hasStringLink(links.mp3) ? 'mp3' : null;
   } else if (normalized === 'slideshow') {
      key = ['slideshow', 'zip'].find((item) => hasStringLink(links[item])) || null;
   } else if (normalized === 'photo') {
      key = Array.isArray(links.no_watermark) && links.no_watermark.length > 0 ? 'no_watermark' : null;
   } else {
      key = links[normalized] ? normalized : null;
   }

   if (!key) {
      throw new SnaptikError(`Format ${normalized} tidak tersedia untuk media ini`, {
         code: 'SNAPTIK_FORMAT_UNAVAILABLE',
         details: { format: normalized, available: Object.keys(links).filter((item) => Boolean(links[item])) },
      });
   }

   const value = links[key];
   const urls = Array.isArray(value) ? value : [value];
   const url = firstUrl(value);
   if (!url) {
      throw new SnaptikError(`Tautan ${key} tidak valid`, {
         code: 'SNAPTIK_MEDIA_UNAVAILABLE',
         details: { format: key },
      });
   }
   return { key, url, urls, multiple: Array.isArray(value) };
}

function safeTitle(title) {
   return String(title || 'tiktok')
      .normalize('NFKC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/g, '')
      .trim()
      .slice(0, 160)
      .trim() || 'tiktok';
}

/**
 * @param {unknown} title
 * @param {unknown} format
 * @returns {string}
 */
export function fileNameFor(title, format = 'video') {
   const normalized = normalizeFormat(format);
   const key =
      normalized === 'auto' || normalized === 'video'
         ? 'no_watermark'
         : normalized === 'audio'
           ? 'mp3'
           : normalized;
   const meta = FORMAT_META[key] || FORMAT_META.no_watermark;
   return `${safeTitle(title)}-${meta.slug}.${meta.ext}`;
}

function formatMeta(selected) {
   if (selected.multiple && selected.key === 'no_watermark') return FORMAT_META.photo;
   return FORMAT_META[selected.key] || FORMAT_META.no_watermark;
}

function createRequestSignal(parentSignal, timeoutMs, label) {
   const controller = new AbortController();
   let timedOut = false;
   let timer = null;

   const abortFromParent = () => controller.abort(parentSignal?.reason);
   if (parentSignal?.aborted) abortFromParent();
   else parentSignal?.addEventListener?.('abort', abortFromParent, { once: true });

   if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
         timedOut = true;
         controller.abort(new SnaptikError(`Timeout ${timeoutMs}ms: ${label}`, { code: 'SNAPTIK_TIMEOUT' }));
      }, timeoutMs);
   }

   return {
      signal: controller.signal,
      timedOut: () => timedOut,
      cleanup() {
         if (timer) clearTimeout(timer);
         parentSignal?.removeEventListener?.('abort', abortFromParent);
      },
   };
}

function isRetryable(error) {
   if (error?.status && RETRYABLE_STATUSES.has(error.status)) return true;
   return ['SNAPTIK_TIMEOUT', 'SNAPTIK_NETWORK_ERROR', 'tiktok_unavailable'].includes(error?.code);
}

function apiError(payload, status, fallback) {
   const message =
      typeof payload?.error === 'string' && payload.error.trim()
         ? payload.error.trim()
         : typeof payload?.message === 'string' && payload.message.trim()
           ? payload.message.trim()
           : fallback;
   const code = typeof payload?.code === 'string' && payload.code.trim() ? payload.code.trim() : 'SNAPTIK_API_ERROR';
   return new SnaptikError(message, { code, status: status ?? null, details: payload ?? null });
}

async function readJsonResponse(response) {
   const text = typeof response.text === 'function' ? await response.text() : '';
   if (!text) return null;
   try {
      return JSON.parse(text);
   } catch {
      return text;
   }
}

async function requestApi(videoUrl, options) {
   const { fetchImpl, timeoutMs, retries, signal } = options;
   let lastError;

   for (let attempt = 0; attempt <= retries; attempt += 1) {
      const lease = createRequestSignal(signal, timeoutMs, '/api/tiktok');
      try {
         const response = await fetchImpl(API_URL, {
            method: 'POST',
            headers: {
               'user-agent': USER_AGENT,
               accept: 'application/json',
               'accept-language': 'id-ID,id;q=0.9,en;q=0.8',
               'content-type': 'application/json',
               origin: SITE_URL,
               referer: TOOL_URL,
            },
            body: JSON.stringify({ url: videoUrl }),
            redirect: 'follow',
            signal: lease.signal,
         });

         let payload;
         try {
            payload = await readJsonResponse(response);
         } catch (error) {
            if (lease.timedOut()) throw new SnaptikError('Timeout saat membaca respons SnapTik', { code: 'SNAPTIK_TIMEOUT' });
            throw error;
         }

         if (!response.ok) {
            throw apiError(payload, response.status, `SnapTik API mengembalikan HTTP ${response.status}`);
         }
         if (payload && typeof payload === 'object' && (payload.error || payload.success === false)) {
            throw apiError(payload, response.status, 'SnapTik gagal memproses video');
         }
         if (!payload || typeof payload !== 'object') {
            throw new SnaptikError('Respons SnapTik bukan JSON valid', {
               code: 'SNAPTIK_BAD_JSON',
               status: response.status,
            });
         }
         return { data: payload, status: response.status, url: response.url || API_URL };
      } catch (error) {
         lastError =
            error instanceof SnaptikError
               ? error
               : new SnaptikError(`Gagal menghubungi SnapTik: ${error?.message ?? error}`, {
                    code: lease.timedOut() ? 'SNAPTIK_TIMEOUT' : 'SNAPTIK_NETWORK_ERROR',
                    cause: error,
                 });
         if (attempt === retries || !isRetryable(lastError)) break;
         await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      } finally {
         lease.cleanup();
      }
   }

   throw lastError;
}

/**
 * Resolve tautan pendek TikTok (vt./vm.) menjadi URL kanonik agar video_id
 * bisa diisi. Kegagalan resolve tidak menggagalkan proses utama.
 *
 * @param {string} videoUrl
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ url: string, video_id: string|null }>}
 */
export async function resolveTiktokUrl(videoUrl, options = {}) {
   const normalized = validateTiktokUrl(videoUrl);
   const fetchImpl = options.fetchImpl ?? globalThis.fetch;
   const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
   const lease = createRequestSignal(options.signal, timeoutMs, 'resolve TikTok URL');

   try {
      let current = new URL(normalized);
      for (let redirect = 0; redirect < 5; redirect += 1) {
         const id = extractVideoId(current.href);
         if (id) return { url: current.href, video_id: id };

         const response = await fetchImpl(current, {
            method: 'HEAD',
            headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
            redirect: 'manual',
            signal: lease.signal,
         });
         await response.body?.cancel?.();

         const location = response.headers?.get?.('location');
         if (!location || response.status < 300 || response.status >= 400) break;
         current = new URL(location, current);
      }
      return { url: current.href, video_id: extractVideoId(current.href) };
   } catch (error) {
      if (lease.timedOut()) {
         throw new SnaptikError('Timeout saat resolve URL TikTok', { code: 'SNAPTIK_TIMEOUT', cause: error });
      }
      throw error instanceof SnaptikError
         ? error
         : new SnaptikError(`Gagal resolve URL TikTok: ${error?.message ?? error}`, {
              code: 'SNAPTIK_NETWORK_ERROR',
              cause: error,
           });
   } finally {
      lease.cleanup();
   }
}

function fileNameFromDisposition(value) {
   if (!value) return null;
   const utf8 = value.match(/filename\*=UTF-8''([^;]+)/i);
   if (utf8) {
      try {
         return decodeURIComponent(utf8[1].trim());
      } catch {
         return utf8[1].trim();
      }
   }
   const plain = value.match(/filename="?([^";]+)"?/i);
   return plain?.[1]?.trim() || null;
}

async function probeMedia(url, options) {
   const lease = createRequestSignal(options.signal, options.timeoutMs, 'probe media');
   try {
      const response = await options.fetchImpl(url, {
         method: 'HEAD',
         headers: { 'user-agent': USER_AGENT, accept: '*/*', referer: TOOL_URL },
         redirect: 'follow',
         signal: lease.signal,
      });
      await response.body?.cancel?.();
      const length = Number(response.headers?.get?.('content-length'));
      return {
         status: response.status,
         content_type: response.headers?.get?.('content-type') || null,
         content_length: Number.isFinite(length) && length >= 0 ? length : null,
         server_file_name: fileNameFromDisposition(response.headers?.get?.('content-disposition')),
      };
   } catch (error) {
      return { error: error?.message ?? String(error) };
   } finally {
      lease.cleanup();
   }
}

async function saveMedia(url, outputPath, options) {
   const lease = createRequestSignal(options.signal, options.timeoutMs, 'download media');
   let file;
   let created = false;
   try {
      const response = await options.fetchImpl(url, {
         headers: {
            'user-agent': USER_AGENT,
            accept: 'video/mp4,audio/mpeg,application/zip,image/jpeg,application/octet-stream;q=0.9,*/*;q=0.5',
            referer: TOOL_URL,
         },
         redirect: 'follow',
         signal: lease.signal,
      });
      const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
      if (!response.ok || !response.body || contentType.includes('text/html') || contentType.includes('application/json')) {
         await response.body?.cancel?.();
         throw new SnaptikError(`URL media mengembalikan HTTP ${response.status} (${contentType || 'tanpa content-type'})`, {
            code: 'SNAPTIK_BAD_MEDIA',
            status: response.status,
         });
      }

      const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
      if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
         await response.body.cancel();
         throw new TypeError('maxDownloadBytes harus angka positif');
      }

      const absolute = path.resolve(outputPath);
      await mkdir(path.dirname(absolute), { recursive: true });
      try {
         file = await open(absolute, 'wx');
         created = true;
      } catch (error) {
         if (error.code === 'EEXIST') {
            throw new SnaptikError(`Berkas ${outputPath} sudah ada`, { code: 'SNAPTIK_FILE_EXISTS', cause: error });
         }
         throw error;
      }

      let bytes = 0;
      await pipeline(
         Readable.fromWeb(response.body),
         new Transform({
            transform(chunk, _encoding, callback) {
               bytes += chunk.length;
               if (bytes > maxBytes) {
                  callback(new SnaptikError(`Unduhan melebihi batas ${maxBytes} byte`, { code: 'SNAPTIK_TOO_LARGE' }));
                  return;
               }
               callback(null, chunk);
            },
         }),
         file.createWriteStream(),
         { signal: lease.signal },
      );

      return {
         path: outputPath,
         bytes,
         content_type: contentType,
         server_file_name: fileNameFromDisposition(response.headers?.get?.('content-disposition')),
      };
   } catch (error) {
      await file?.close().catch(() => {});
      if (created) await rm(outputPath, { force: true }).catch(() => {});
      if (lease.timedOut()) {
         throw new SnaptikError(`Timeout mengunduh media setelah ${options.timeoutMs}ms`, {
            code: 'SNAPTIK_TIMEOUT',
            cause: error,
         });
      }
      throw error;
   } finally {
      lease.cleanup();
   }
}

/**
 * Scrape metadata dan tautan unduhan SnapTik, lalu opsional unduh media.
 *
 * @param {string} videoUrl URL TikTok pendek/panjang
 * @param {object} [options]
 * @param {string} [options.format] `auto`, `video`, `audio`, atau key format SnapTik
 * @param {string} [options.outputPath] path file media yang akan diunduh
 * @param {string} [options.downloadPath] alias untuk outputPath
 * @param {number} [options.timeoutMs] timeout request API/resolve/probe
 * @param {number} [options.retries] jumlah retry untuk error jaringan/5xx
 * @param {number} [options.maxDownloadBytes] batas ukuran media
 * @param {number} [options.downloadTimeoutMs] timeout unduhan
 * @param {boolean} [options.probe] cek metadata media via HEAD bila tidak mengunduh
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function snaptikToolkit(videoUrl, options = {}) {
   const {
      format = 'auto',
      outputPath,
      downloadPath,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      retries = 2,
      maxDownloadBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
      downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
      probe = true,
      signal,
      fetchImpl = globalThis.fetch,
   } = options;

   if (typeof fetchImpl !== 'function') throw new TypeError('fetch tidak tersedia di runtime ini');
   if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs harus angka positif');
   if (!Number.isInteger(retries) || retries < 0) throw new TypeError('retries harus bilangan bulat >= 0');

   const normalizedUrl = validateTiktokUrl(videoUrl);
   const selectedFormat = normalizeFormat(format);
   const targetPath = outputPath ?? downloadPath ?? null;
   const resolutionPromise = resolveTiktokUrl(normalizedUrl, { fetchImpl, timeoutMs, signal }).catch((error) => ({
      url: normalizedUrl,
      video_id: null,
      error: error?.message ?? String(error),
   }));
   const api = await requestApi(normalizedUrl, { fetchImpl, timeoutMs, retries, signal });
   const resolved = await resolutionPromise;
   const data = api.data;

   const links = collectDownloadLinks(data);
   const photos = Array.isArray(data.photos)
      ? data.photos
           .map((photo) => (typeof photo === 'string' ? photo : photo?.url))
           .filter((photo) => typeof photo === 'string' && /^https?:\/\//i.test(photo))
      : [];
   if (Object.keys(links).length === 0 && photos.length === 0) {
      throw new SnaptikError('SnapTik tidak mengembalikan tautan unduhan', {
         code: 'SNAPTIK_MEDIA_UNAVAILABLE',
         details: data,
      });
   }

   const selected = chooseDownload(links, selectedFormat);
   const meta = formatMeta(selected);
   const author = data.author && typeof data.author === 'object' ? data.author : {};
   const statistics = data.statistics && typeof data.statistics === 'object' ? data.statistics : {};
   const title = data.title || data.description || null;
   const file_name = fileNameFor(title, selected.multiple && selected.key === 'no_watermark' ? 'photo' : selected.key);

   let media = null;
   if (targetPath) {
      media = await saveMedia(selected.url, targetPath, {
         fetchImpl,
         timeoutMs: downloadTimeoutMs,
         maxBytes: maxDownloadBytes,
         signal,
      });
   } else if (probe) {
      media = await probeMedia(selected.url, { fetchImpl, timeoutMs, signal });
   }

   const result = {
      video_id: resolved.video_id ?? extractVideoId(data.video_id) ?? extractVideoId(data.id) ?? extractVideoId(resolved.url),
      url: normalizedUrl,
      resolved_url: resolved.url ?? normalizedUrl,
      title,
      description: data.description || null,
      author: {
         nickname: author.nickname || data.artist || null,
         unique_id: author.uniqueId || author.unique_id || null,
         signature: author.signature || null,
         avatar: author.avatar || null,
         avatar_thumb: author.avatarThumb || author.avatar_thumb || null,
      },
      artist: data.artist || author.nickname || null,
      thumbnail: data.cover || normalizeLink(data.download_link?.thumbnail) || null,
      dynamic_cover: data.dynamic_cover || null,
      cover_alternates: Array.isArray(data.cover_alternates) ? data.cover_alternates.filter((url) => typeof url === 'string') : [],
      duration: Number.isFinite(Number(data.duration)) ? Number(data.duration) : null,
      music_duration: Number.isFinite(Number(data.music_duration)) ? Number(data.music_duration) : null,
      statistics: {
         play_count: Number(statistics.play_count) || 0,
         digg_count: Number(statistics.digg_count) || 0,
         comment_count: Number(statistics.comment_count) || 0,
         share_count: Number(statistics.share_count) || 0,
      },
      audio: {
         title: data.audio?.title || title,
         artist: data.artist || author.nickname || null,
         duration: Number.isFinite(Number(data.music_duration)) ? Number(data.music_duration) : null,
         source_url: data.audio && typeof data.audio === 'object' ? data.audio.play_url || data.audio.url || null : data.audio || null,
      },
      format: selected.key,
      format_label: meta.label,
      quality: meta.quality,
      file_name,
      download_url: selected.url,
      content_type: media?.content_type || meta.content_type,
      content_length: media?.bytes ?? media?.content_length ?? null,
      available_formats: DOWNLOAD_KEYS.filter((key) => Boolean(links[key])),
      download_links: links,
      photos,
      extract_source: data.extract_source || null,
      provider_status: data.status || null,
   };

   if (selected.urls.length > 1) result.download_urls = selected.urls;
   if (resolved.error) result.resolve_error = resolved.error;
   if (media?.error) result.media_probe_error = media.error;
   if (media && !media.error) result.media = media;
   if (media?.path) result.file = { path: media.path, bytes: media.bytes, content_type: media.content_type };

   return {
      status: api.status ?? 200,
      success: true,
      message: 'Media TikTok berhasil diproses',
      source: 'snaptik',
      result,
   };
}

const res = await snaptikToolkit("https://vt.tiktok.com/ZSs7twf31/")
console.log(res)
export { snaptikToolkit as snaptik };
export { snaptikToolkit as snaptikDownloader };

export default snaptikToolkit;
