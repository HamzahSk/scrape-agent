/**
 * SaveFrom.co.id downloader — standalone, ESM, tanpa Chromium.
 *
 * Scraper ini memakai API publik yang dipanggil halaman savefrom.co.id
 * (hasil inspeksi DevTools/Chrome):
 *
 *   POST https://api-wh.savefrom.co.id/api/convert
 *   sf_url=<url>&ts=<ms>&_ts=<konstanta>&_tsc=0&_sv=2&_s=<hmac>
 *
 * `_s` adalah HMAC-SHA256 dari `${url}${ts}` dengan kunci yang tertanam di
 * chunk penanda tangan halaman. Respons berisi metadata video, opsi MP4
 * langsung (googlevideo), opsi konversi (`du.sf-converter.com/convert`) dan
 * opsi audio. Opsi konversi di-resolve lewat redirect HTTP ke CDN
 * `nsf-*.sf-converter.com` yang mengirim berkas MP4 utuh.
 *
 * Pemakaian:
 *
 *   import savefrom from './savefrom-toolkit.js';
 *
 *   const hasil = await savefrom('https://youtu.be/6WHizJ8CSPY');
 *   console.log(hasil.result.download_url);
 *
 *   await savefrom('https://youtu.be/6WHizJ8CSPY', {
 *      quality: '720',
 *      outputPath: 'out/video.mp4',
 *   });
 */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SITE_URL = 'https://savefrom.co.id';
const API_URL = 'https://api-wh.savefrom.co.id/api/convert';
const USER_AGENT =
   'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
   'Chrome/131.0.0.0 Safari/537.36';
const REFERER = `${SITE_URL}/`;
const SIGNATURE_KEY = 'b8a6f70e1e361d4218312c62693de809f18b29feed639e8115ed9ec6cb50a880';
const SIGNATURE_VERSION = '2';
const STATIC_TIMESTAMP = '1796559574158';
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const DEFAULT_CONVERTER_POLL_INTERVAL = 2000;
const DEFAULT_CONVERTER_MAX_POLLS = 90;
const DEFAULT_CONVERTER_NAVIGATION_TIMEOUT_MS = 120_000;
const CONVERTER_ORIGIN = 'https://du.sf-converter.com';
const CONVERTER_READY_STATUSES = new Set(['finished', 'converted', 'completed']);
const CONVERTER_FAILED_STATUSES = new Set(['failed', 'cancelled']);
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522]);

const MEDIA_FORMATS = Object.freeze({
   mp4: { ext: 'mp4', content_type: 'video/mp4', kind: 'video' },
   mp3: { ext: 'mp3', content_type: 'audio/mpeg', kind: 'audio' },
});

export class SavefromError extends Error {
   /**
    * @param {string} message
    * @param {{ code?: string, status?: number|null, details?: unknown, cause?: unknown }} [options]
    */
   constructor(message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = 'SavefromError';
      this.code = options.code ?? 'SAVEFROM_FAILED';
      this.status = options.status ?? null;
      this.details = options.details ?? null;
   }

   toJSON() {
      return { name: this.name, code: this.code, status: this.status, message: this.message };
   }
}

function cleanTrailingPunctuation(value) {
   return value.replace(/[)\]}>,.!?;:'"`]+$/, '');
}

/**
 * Terima URL video apa pun yang didukung SaveFrom, termasuk saat URL
 * ditempel di tengah teks share.
 *
 * @param {unknown} value
 * @returns {string} URL ternormalisasi
 */
export function validateVideoUrl(value) {
   const text = String(value ?? '').trim();
   if (!text) {
      throw new SavefromError('URL video tidak boleh kosong', { code: 'SAVEFROM_BAD_INPUT' });
   }

   const embedded = text.match(/https?:\/\/[^\s<>"']+/i);
   let candidate = embedded ? cleanTrailingPunctuation(embedded[0]) : cleanTrailingPunctuation(text);
   if (!/^[a-z][a-z\d+.-]*:\/\//i.test(candidate)) {
      if (/^(?:[a-z\d-]+\.)+[a-z]{2,}(?:\/|$)/i.test(candidate)) candidate = `https://${candidate}`;
   }

   let url;
   try {
      url = new URL(candidate);
   } catch {
      throw new SavefromError('URL video tidak valid', { code: 'SAVEFROM_BAD_INPUT' });
   }
   if (!['http:', 'https:'].includes(url.protocol)) {
      throw new SavefromError('URL harus memakai http atau https', { code: 'SAVEFROM_BAD_INPUT' });
   }
   return url.href;
}

/**
 * Ambil ID YouTube dari URL apa pun (youtu.be, watch?v=, shorts, embed).
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function extractYoutubeId(value) {
   const text = String(value ?? '');
   const short = text.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
   if (short) return short[1];
   const query = text.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
   if (query) return query[1];
   const pathMatch = text.match(/\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})/);
   return pathMatch?.[1] ?? null;
}

/**
 * Bangun body form bertanda tangan untuk `/api/convert`.
 *
 * @param {string} videoUrl
 * @param {{ timestamp?: number|string, key?: string, version?: string, staticTimestamp?: string }} [options]
 * @returns {URLSearchParams}
 */
export function signRequestBody(videoUrl, options = {}) {
   const ts = String(options.timestamp ?? Date.now());
   const key = options.key ?? SIGNATURE_KEY;
   const signature = createHmac('sha256', Buffer.from(key, 'hex'))
      .update(`${videoUrl}${ts}`)
      .digest('hex');
   return new URLSearchParams({
      sf_url: videoUrl,
      ts,
      _ts: options.staticTimestamp ?? STATIC_TIMESTAMP,
      _tsc: '0',
      _sv: options.version ?? SIGNATURE_VERSION,
      _s: signature,
   });
}

function safeTitle(title) {
   return (
      String(title || 'video')
         .normalize('NFKC')
         .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
         .replace(/\s+/g, ' ')
         .replace(/[. ]+$/g, '')
         .trim()
         .slice(0, 160) || 'video'
   );
}

/**
 * @param {unknown} title
 * @param {unknown} quality
 * @param {string} [ext]
 * @returns {string}
 */
export function fileNameFor(title, quality, ext = 'mp4') {
   const label = String(quality ?? '').trim();
   const suffix = label && label !== 'audio' ? ` ${label}p` : '';
   return `${safeTitle(title)}${suffix}.${ext}`;
}

function parseDurationSeconds(value) {
   if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
   const text = String(value ?? '').trim();
   if (!text) return null;
   if (/^\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text));
   const parts = text.split(':').map(Number);
   if (parts.some((part) => !Number.isFinite(part))) return null;
   return parts.reduce((total, part) => total * 60 + part, 0);
}

function qualityNumber(value) {
   const match = String(value ?? '').match(/\d{2,4}/);
   return match ? Number(match[0]) : null;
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

function absoluteMediaUrl(value) {
   if (typeof value !== 'string') return null;
   const url = value.trim();
   if (/^https?:\/\//i.test(url)) return url;
   if (url.startsWith('//')) return `https:${url}`;
   return null;
}

function optionKey(format, quality) {
   return `${format}:${quality}`;
}

/**
 * Ubah respons `/api/convert` menjadi daftar opsi unduhan yang bisa dipilih.
 * Opsi `#local-converter` (token audio lokal) ditandai `local: true` dan tidak
 * bisa diunduh langsung karena endpoint-nya hanya hidup di SPA SaveFrom.
 *
 * @param {Record<string, any>} data
 * @returns {{ meta: Record<string, any>, options: Array<Record<string, any>> }}
 */
export function parseConvertResponse(data) {
   if (!data || typeof data !== 'object') {
      throw new SavefromError('Respons SaveFrom bukan objek JSON', { code: 'SAVEFROM_BAD_JSON' });
   }

   const meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
   const options = [];
   const seen = new Set();

   const push = (option) => {
      const key = optionKey(option.format, option.quality);
      if (seen.has(key)) return;
      seen.add(key);
      options.push(option);
   };

   for (const entry of Array.isArray(data.url) ? data.url : []) {
      if (!entry || typeof entry !== 'object') continue;
      const format = String(entry.ext || entry.type || 'mp4').toLowerCase();
      if (!MEDIA_FORMATS[format]) continue;
      const quality = String(entry.quality || entry.subname || entry.qualityNumber || '').trim();
      if (!quality) continue;

      const isConverter = Boolean(entry.isConverterUI);
      const url = absoluteMediaUrl(entry.url);
      if (!isConverter && !url) continue;

      push({
         key: optionKey(format, quality),
         format,
         kind: MEDIA_FORMATS[format].kind,
         quality,
         quality_number: qualityNumber(entry.qualityNumber ?? quality),
         label: `${format.toUpperCase()} ${entry.subname || quality}`,
         ext: MEDIA_FORMATS[format].ext,
         content_type: MEDIA_FORMATS[format].content_type,
         provider: isConverter ? 'converter' : 'direct',
         is_converter: isConverter,
         downloadable: entry.downloadable !== false && !entry.isDrm,
         url,
         content_length: Number(entry.contentLength ?? entry.filesize) || null,
         itag: entry.itag ?? null,
         video_codec: entry.videoCodec ?? null,
         audio_codec: entry.audioCodec ?? null,
         local: false,
      });
   }

   for (const [format, qualities] of Object.entries(data.stream || {})) {
      if (!MEDIA_FORMATS[format] || !qualities || typeof qualities !== 'object') continue;
      for (const [qualityKey, entry] of Object.entries(qualities)) {
         if (!entry || typeof entry !== 'object') continue;
         const quality = String(entry.quality || qualityKey).replace(/[pk]$/i, '').trim();
         const streams = Array.isArray(entry.streams) ? entry.streams : [];
         const direct = streams.map(absoluteMediaUrl).find(Boolean);
         const local = !direct && streams.some((stream) => typeof stream === 'string');
         push({
            key: optionKey(format, quality),
            format,
            kind: MEDIA_FORMATS[format].kind,
            quality,
            quality_number: qualityNumber(quality),
            label: `${format.toUpperCase()} ${entry.quality || qualityKey}`,
            ext: MEDIA_FORMATS[format].ext,
            content_type: MEDIA_FORMATS[format].content_type,
            provider: direct ? 'stream' : 'local',
            is_converter: false,
            downloadable: Boolean(direct),
            url: direct ?? null,
            content_length: null,
            itag: null,
            video_codec: null,
            audio_codec: null,
            local,
            streams,
         });
      }
   }

   return { meta, options };
}

/**
 * Pilih opsi unduhan sesuai format/kualitas.
 *
 * @param {Array<Record<string, any>>} options
 * @param {{ format?: string, quality?: string|number }} [selection]
 * @returns {Record<string, any>}
 */
export function chooseOption(options, selection = {}) {
   const format = String(selection.format ?? 'auto').trim().toLowerCase();
   const wanted = String(selection.quality ?? '').trim().toLowerCase().replace(/p$/, '');
   const usable = options.filter((option) => option.downloadable && option.url);
   const kind = format === 'audio' || format === 'mp3' ? 'audio' : 'video';

   let candidates = usable.filter((option) => option.kind === kind);
   if (candidates.length === 0) {
      const available = usable.map((option) => option.key);
      throw new SavefromError(
         kind === 'audio'
            ? 'SaveFrom tidak menyediakan tautan audio yang bisa diunduh untuk media ini'
            : 'SaveFrom tidak mengembalikan tautan unduhan untuk media ini',
         {
            code: kind === 'audio' ? 'SAVEFROM_AUDIO_UNAVAILABLE' : 'SAVEFROM_MEDIA_UNAVAILABLE',
            details: { format, available },
         },
      );
   }

   if (/^(?:best|max|auto)$/.test(wanted)) {
      // pilih kualitas tertinggi
   } else if (/^\d+$/.test(wanted)) {
      const exact = candidates.filter((option) => option.quality_number === Number(wanted) || option.quality === wanted);
      if (exact.length === 0) {
         const available = candidates.map((option) => option.key);
         throw new SavefromError(`Kualitas ${wanted}p tidak tersedia`, {
            code: 'SAVEFROM_FORMAT_UNAVAILABLE',
            details: { quality: wanted, available },
         });
      }
      candidates = exact;
   } else if (format === 'video' || format === 'audio') {
      // format saja: ambil kualitas tertinggi
   } else if (format !== 'auto') {
      const available = usable.map((option) => option.key);
      throw new SavefromError(`Format tidak didukung: ${selection.format}`, {
         code: 'SAVEFROM_FORMAT_UNAVAILABLE',
         details: { format: selection.format, available },
      });
   }

   candidates.sort((a, b) => {
      const byQuality = (b.quality_number ?? 0) - (a.quality_number ?? 0);
      if (byQuality !== 0) return byQuality;
      // tautan konversi lebih portabel daripada URL googlevideo yang terikat IP
      return (b.provider === 'converter' ? 1 : 0) - (a.provider === 'converter' ? 1 : 0);
   });
   return candidates[0];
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
         controller.abort(new SavefromError(`Timeout ${timeoutMs}ms: ${label}`, { code: 'SAVEFROM_TIMEOUT' }));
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

function requestErrorCode(error, lease) {
   if (lease.timedOut() || error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'SAVEFROM_TIMEOUT';
   return 'SAVEFROM_NETWORK_ERROR';
}

function apiError(payload, status, fallback) {
   const message =
      (typeof payload?.message === 'string' && payload.message.trim()) ||
      (typeof payload?.error === 'string' && payload.error.trim()) ||
      fallback;
   const invalid = payload?.invalid_request === true || /invalid_request/i.test(String(payload?.code ?? ''));
   return new SavefromError(message, {
      code: invalid ? 'SAVEFROM_INVALID_REQUEST' : 'SAVEFROM_API_ERROR',
      status: status ?? null,
      details: payload ?? null,
   });
}

async function readJson(response) {
   const text = await response.text();
   if (!text) return null;
   try {
      return JSON.parse(text);
   } catch {
      return text;
   }
}

async function requestConversion(videoUrl, options) {
   const { fetchImpl, timeoutMs, retries, signal, signature } = options;
   let lastError;

   for (let attempt = 0; attempt <= retries; attempt += 1) {
      const lease = createRequestSignal(signal, timeoutMs, '/api/convert');
      try {
         const response = await fetchImpl(API_URL, {
            method: 'POST',
            headers: {
               'User-Agent': USER_AGENT,
               Accept: 'application/json, text/plain, */*',
               'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
               'Content-Type': 'application/x-www-form-urlencoded',
               Origin: SITE_URL,
               Referer: REFERER,
            },
            body: signRequestBody(videoUrl, signature).toString(),
            signal: lease.signal,
         });

         let payload;
         try {
            payload = await readJson(response);
         } catch (error) {
            throw new SavefromError('Gagal membaca respons SaveFrom', {
               code: requestErrorCode(error, lease),
               cause: error,
            });
         }

         if (!response.ok) throw apiError(payload, response.status, `SaveFrom mengembalikan HTTP ${response.status}`);
         if (!payload || typeof payload !== 'object') {
            throw new SavefromError('Respons SaveFrom bukan JSON valid', {
               code: 'SAVEFROM_BAD_JSON',
               status: response.status,
            });
         }
         if (payload.invalid_request === true || payload.info === -1) {
            throw apiError(payload, response.status, 'SaveFrom menolak permintaan (tanda tangan tidak valid)');
         }
         if (payload.success === false) {
            throw apiError(payload, response.status, 'SaveFrom gagal memproses video');
         }
         return { data: payload, status: response.status };
      } catch (error) {
         lastError =
            error instanceof SavefromError
               ? error
               : new SavefromError(`Gagal menghubungi SaveFrom: ${error?.message ?? error}`, {
                    code: requestErrorCode(error, lease),
                    cause: error,
                 });
         const retryable =
            RETRYABLE_STATUSES.has(lastError.status) || ['SAVEFROM_TIMEOUT', 'SAVEFROM_NETWORK_ERROR'].includes(lastError.code);
         if (attempt === retries || !retryable) break;
         await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
      } finally {
         lease.cleanup();
      }
   }

   throw lastError;
}

function sleepWithSignal(ms, signal) {
   return new Promise((resolve, reject) => {
      if (!Number.isFinite(ms) || ms <= 0) {
         resolve();
         return;
      }
      const abort = () => {
         clearTimeout(timer);
         signal?.removeEventListener?.('abort', abort);
         reject(signal?.reason ?? new SavefromError('Dibatalkan', { code: 'SAVEFROM_ABORTED' }));
      };
      const timer = setTimeout(() => {
         signal?.removeEventListener?.('abort', abort);
         resolve();
      }, ms);
      if (signal?.aborted) abort();
      else signal?.addEventListener?.('abort', abort, { once: true });
   });
}

/**
 * Halaman `/go?t=<taskId>` adalah task konversi yang dipoll klien.
 * Status akhir berisi `downloadUrl` ke CDN.
 *
 * @param {string} origin
 * @param {string} taskId
 * @param {{ fetchImpl: typeof fetch, timeoutMs: number, pollIntervalMs: number, maxPolls: number, signal?: AbortSignal }} options
 * @returns {Promise<string>}
 */
async function pollConverterTask(origin, taskId, options) {
   const { fetchImpl, timeoutMs, pollIntervalMs, maxPolls, signal } = options;
   let lastStep = null;

   const touchLease = createRequestSignal(signal, timeoutMs, 'converter task touch');
   try {
      const response = await fetchImpl(`${origin}/tasks/${encodeURIComponent(taskId)}/touch?v=${randomUUID()}`, {
         method: 'POST',
         headers: { 'User-Agent': USER_AGENT, Accept: '*/*', Referer: REFERER },
         signal: touchLease.signal,
      });
      await response.body?.cancel?.();
   } catch {
      // touch bersifat opsional; lanjut ke polling
   } finally {
      touchLease.cleanup();
   }

   for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      const lease = createRequestSignal(signal, timeoutMs, 'converter task status');
      let status;
      try {
         const response = await fetchImpl(`${origin}/tasks/${encodeURIComponent(taskId)}/status?v=${randomUUID()}`, {
            method: 'GET',
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', Referer: REFERER },
            signal: lease.signal,
         });
         if (!response.ok) {
            throw new SavefromError(`Task converter mengembalikan HTTP ${response.status}`, {
               code: 'SAVEFROM_MEDIA_UNAVAILABLE',
               status: response.status,
            });
         }
         status = await response.json();
      } finally {
         lease.cleanup();
      }

      const downloadUrl = absoluteMediaUrl(status?.downloadUrl);
      if (downloadUrl) return downloadUrl;
      lastStep = status?.step ?? status?.status ?? lastStep;
      if (CONVERTER_FAILED_STATUSES.has(String(status?.status ?? '').toLowerCase())) {
         throw new SavefromError('Konversi SaveFrom gagal atau dibatalkan', {
            code: 'SAVEFROM_MEDIA_UNAVAILABLE',
            details: { task_id: taskId, status },
         });
      }
      if (CONVERTER_READY_STATUSES.has(String(status?.status ?? '').toLowerCase()) && !downloadUrl) {
         throw new SavefromError('Konversi selesai tetapi tautan unduhan kosong', {
            code: 'SAVEFROM_MEDIA_UNAVAILABLE',
            details: { task_id: taskId, status },
         });
      }
      if (attempt + 1 < maxPolls) await sleepWithSignal(pollIntervalMs, signal);
   }

   throw new SavefromError(`Konversi SaveFrom belum selesai setelah ${maxPolls} pemeriksaan`, {
      code: 'SAVEFROM_CONVERT_TIMEOUT',
      details: { task_id: taskId, last_step: lastStep },
   });
}

/**
 * Ikuti redirect opsi `du.sf-converter.com/convert?payload=...` sampai URL
 * berkas di CDN. Redirect hanya dibuat bila request meminta HTML. Bila server
 * membalas halaman task `/go?t=...`, status task dipoll sampai `downloadUrl`
 * tersedia.
 *
 * @param {string} converterUrl
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, navigationTimeoutMs?: number, pollIntervalMs?: number, maxPolls?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
export async function resolveConverterUrl(converterUrl, options = {}) {
   const fetchImpl = options.fetchImpl ?? globalThis.fetch;
   const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
   const navigationTimeoutMs = options.navigationTimeoutMs ?? Math.max(timeoutMs, DEFAULT_CONVERTER_NAVIGATION_TIMEOUT_MS);
   const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_CONVERTER_POLL_INTERVAL;
   const maxPolls = options.maxPolls ?? DEFAULT_CONVERTER_MAX_POLLS;
   let current = converterUrl;

   try {
      for (let hop = 0; hop < 6; hop += 1) {
         // Setelah beberapa hop, host berubah dari du.sf-converter.com ke CDN
         // (mis. nsf-*.sf-converter.com/prod-new/download/...). Hop yang masih
         // di du.sf-converter.com (/convert, /go) harus diteruskan.
         if (hop > 0) {
            const url = new URL(current);
            if (url.hostname.toLowerCase() !== 'du.sf-converter.com') return current;
            if (url.pathname === '/go' || url.pathname.startsWith('/go/')) {
               const taskId = url.searchParams.get('t');
               if (!taskId) {
                  throw new SavefromError('Halaman converter tidak menyertakan ID task', {
                     code: 'SAVEFROM_MEDIA_UNAVAILABLE',
                  });
               }
               return await pollConverterTask(url.origin || CONVERTER_ORIGIN, taskId, {
                  fetchImpl,
                  timeoutMs,
                  pollIntervalMs,
                  maxPolls,
                  signal: options.signal,
               });
            }
         }

         const lease = createRequestSignal(options.signal, navigationTimeoutMs, 'resolve converter');
         let response;
         try {
            response = await fetchImpl(current, {
               method: 'GET',
               headers: {
                  'User-Agent': USER_AGENT,
                  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                  'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
                  Referer: REFERER,
               },
               redirect: 'manual',
               signal: lease.signal,
            });
         } catch (error) {
            if (error instanceof SavefromError) throw error;
            throw new SavefromError(`Gagal resolve tautan converter: ${error?.message ?? error}`, {
               code: requestErrorCode(error, lease),
               cause: error,
            });
         } finally {
            lease.cleanup();
         }

         const location = response.headers?.get?.('location');
         await response.body?.cancel?.();
         if (!location) {
            if (response.ok) {
               throw new SavefromError('Converter SaveFrom tidak memberikan tautan berkas', {
                  code: 'SAVEFROM_MEDIA_UNAVAILABLE',
                  status: response.status,
               });
            }
            throw new SavefromError(`Converter SaveFrom mengembalikan HTTP ${response.status}`, {
               code: 'SAVEFROM_MEDIA_UNAVAILABLE',
               status: response.status,
            });
         }
         current = new URL(location, current).href;
      }
      return current;
   } catch (error) {
      if (error instanceof SavefromError) throw error;
      throw new SavefromError(`Gagal resolve tautan converter: ${error?.message ?? error}`, {
         code: 'SAVEFROM_NETWORK_ERROR',
         cause: error,
      });
   }
}

async function probeMedia(url, options) {
   const lease = createRequestSignal(options.signal, options.timeoutMs, 'probe media');
   try {
      const response = await options.fetchImpl(url, {
         method: 'GET',
         headers: {
            'User-Agent': USER_AGENT,
            Accept: '*/*',
            ...(options.referer ? { Referer: options.referer } : {}),
            Range: 'bytes=0-0',
         },
         redirect: 'follow',
         signal: lease.signal,
      });
      const range = response.headers?.get?.('content-range');
      const total = range ? Number(range.split('/')[1]) : Number(response.headers?.get?.('content-length'));
      await response.body?.cancel?.();
      return {
         status: response.status,
         content_type: response.headers?.get?.('content-type') || null,
         content_length: Number.isFinite(total) && total > 0 ? total : null,
         content_disposition: response.headers?.get?.('content-disposition') || null,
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
   const absolute = path.resolve(outputPath);

   try {
      const response = await options.fetchImpl(url, {
         headers: {
            'User-Agent': USER_AGENT,
            Accept: 'video/mp4,audio/mpeg,application/octet-stream;q=0.9,*/*;q=0.5',
            Referer: REFERER,
         },
         redirect: 'follow',
         signal: lease.signal,
      });
      const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
      if (!response.ok || !response.body || contentType.includes('text/html') || contentType.includes('application/json')) {
         await response.body?.cancel?.();
         throw new SavefromError(`URL media mengembalikan HTTP ${response.status} (${contentType || 'tanpa content-type'})`, {
            code: 'SAVEFROM_BAD_MEDIA',
            status: response.status,
         });
      }

      const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
      if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
         await response.body.cancel();
         throw new TypeError('maxDownloadBytes harus angka positif');
      }

      await mkdir(path.dirname(absolute), { recursive: true });
      try {
         file = await open(absolute, 'wx');
         created = true;
      } catch (error) {
         if (error.code === 'EEXIST') {
            throw new SavefromError(`Berkas ${outputPath} sudah ada`, { code: 'SAVEFROM_FILE_EXISTS', cause: error });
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
                  callback(new SavefromError(`Unduhan melebihi batas ${maxBytes} byte`, { code: 'SAVEFROM_TOO_LARGE' }));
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
      if (created) await rm(absolute, { force: true }).catch(() => {});
      if (error instanceof SavefromError) throw error;
      throw new SavefromError(`Gagal mengunduh media: ${error?.message ?? error}`, {
         code: lease.timedOut() ? 'SAVEFROM_TIMEOUT' : 'SAVEFROM_DOWNLOAD_ERROR',
         cause: error,
      });
   } finally {
      lease.cleanup();
   }
}

/**
 * Scrape metadata dan tautan unduhan SaveFrom, lalu opsional unduh media.
 *
 * @param {string} videoUrl URL video (YouTube dan situs lain yang didukung)
 * @param {object} [options]
 * @param {'auto'|'video'|'audio'|string} [options.format] `auto`, `video`, `audio`, atau kualitas (`720`)
 * @param {string|number} [options.quality] kualitas yang diinginkan, mis. `720`
 * @param {string} [options.outputPath] path berkas media yang akan diunduh
 * @param {string} [options.downloadPath] alias untuk outputPath
 * @param {number} [options.timeoutMs] timeout request API/resolve/probe
 * @param {number} [options.retries] jumlah retry untuk error jaringan/5xx
 * @param {number} [options.maxDownloadBytes] batas ukuran media
 * @param {number} [options.downloadTimeoutMs] timeout unduhan
 * @param {boolean} [options.probe] cek metadata media bila tidak mengunduh
 * @param {number} [options.converterPollIntervalMs] jeda polling task converter
 * @param {number} [options.converterMaxPolls] jumlah maksimum polling task converter
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.signatureKey] override kunci HMAC (bila situs merotasi)
 */
export async function savefromToolkit(videoUrl, options = {}) {
   const {
      format = 'auto',
      quality,
      outputPath,
      downloadPath,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      retries = 2,
      maxDownloadBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
      downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
      probe = true,
      converterPollIntervalMs = DEFAULT_CONVERTER_POLL_INTERVAL,
      converterMaxPolls = DEFAULT_CONVERTER_MAX_POLLS,
      signal,
      fetchImpl = globalThis.fetch,
      signatureKey,
   } = options;

   if (typeof fetchImpl !== 'function') throw new TypeError('fetch tidak tersedia di runtime ini');
   if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs harus angka positif');
   if (!Number.isInteger(retries) || retries < 0) throw new TypeError('retries harus bilangan bulat >= 0');

   const normalizedUrl = validateVideoUrl(videoUrl);
   const api = await requestConversion(normalizedUrl, {
      fetchImpl,
      timeoutMs,
      retries,
      signal,
      signature: signatureKey ? { key: signatureKey } : {},
   });
   const { meta, options: mediaOptions } = parseConvertResponse(api.data);
   const selected = chooseOption(mediaOptions, { format, quality });
   const sourceUrl = normalizeSourceUrl(meta.source) ?? normalizedUrl;
   const title = meta.title || null;
   const fileExt = MEDIA_FORMATS[selected.format].ext;
   const file_name = fileNameFor(title, selected.kind === 'audio' ? 'audio' : selected.quality, fileExt);

   let downloadUrl = selected.url;
   if (selected.is_converter) {
      downloadUrl = await resolveConverterUrl(selected.url, {
         fetchImpl,
         timeoutMs,
         pollIntervalMs: converterPollIntervalMs,
         maxPolls: converterMaxPolls,
         signal,
      });
   }

   let media = null;
   const targetPath = outputPath ?? downloadPath ?? null;
   if (targetPath) {
      media = await saveMedia(downloadUrl, targetPath, {
         fetchImpl,
         timeoutMs: downloadTimeoutMs,
         maxBytes: maxDownloadBytes,
         signal,
      });
   } else if (probe) {
      media = await probeMedia(downloadUrl, { fetchImpl, timeoutMs, signal, referer: REFERER });
   }

   const availableFormats = mediaOptions
      .filter((option) => option.downloadable && option.url)
      .map((option) => option.key);
   const downloadLinks = {};
   for (const option of mediaOptions) {
      if (!option.downloadable || !option.url) continue;
      downloadLinks[option.key] = option.url;
   }

   const result = {
      video_id: api.data.id || extractYoutubeId(sourceUrl),
      url: normalizedUrl,
      resolved_url: sourceUrl,
      title,
      description: null,
      duration: meta.duration || null,
      duration_seconds: parseDurationSeconds(meta.duration),
      thumbnail: normalizeSourceUrl(api.data.thumb),
      tags: meta.tags ? String(meta.tags).split(',').map((tag) => tag.trim()).filter(Boolean) : [],
      subtitle: meta.subtitle ?? null,
      format: selected.format,
      quality: selected.kind === 'audio' ? selected.quality : selected.quality,
      quality_label: selected.label,
      file_name,
      ext: fileExt,
      content_type: media?.content_type || selected.content_type,
      content_length: media?.content_length ?? media?.bytes ?? selected.content_length ?? null,
      download_url: downloadUrl,
      available_formats: availableFormats,
      download_links: downloadLinks,
      media_options: mediaOptions.map((option) => ({
         key: option.key,
         format: option.format,
         quality: option.quality,
         label: option.label,
         provider: option.provider,
         downloadable: option.downloadable,
         url: option.url,
      })),
   };

   if (media?.error) result.media_probe_error = media.error;
   if (media && !media.error) {
      result.media = {
         status: media.status,
         content_type: media.content_type,
         content_length: media.content_length ?? media.bytes ?? null,
         server_file_name: media.server_file_name ?? null,
      };
   }
   if (media?.path) {
      result.file = { path: media.path, bytes: media.bytes, content_type: media.content_type };
      if (media.server_file_name) result.file.server_file_name = media.server_file_name;
   }

   return {
      status: api.status ?? 200,
      success: true,
      message: 'Media berhasil diproses',
      source: 'savefrom',
      result,
   };
}

function normalizeSourceUrl(value) {
   if (typeof value !== 'string' || !value) return null;
   return absoluteMediaUrl(value) ?? value;
}

export { savefromToolkit as savefrom };
export { savefromToolkit as savefromDownloader };

export default savefromToolkit;
