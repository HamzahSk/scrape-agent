/**
 * ChatGPT web (chatgpt.com/backend-api) — standalone, ESM, metode cookie.
 *
 * Berbeda dari `chatgpt-toolkit.js` (jalur tamu Android), toolkit ini memakai
 * sesi akun yang sudah login di browser: cookie Netscape (hasil ekspor
 * Cookie-Editor / DevTools) ditukar menjadi `accessToken` lewat
 * `GET /api/auth/session`, lalu dipakai untuk seluruh endpoint `backend-api`.
 *
 * Fitur:
 *   - login via cookie file / cookie string, cookie hasil rotasi disimpan balik
 *   - chat streaming + melanjutkan percakapan (conversation_id + parent)
 *   - unggah file/gambar (files -> Azure blob -> /uploaded) lalu kirim sebagai
 *     lampiran (image_asset_pointer / metadata.attachments)
 *   - buat gambar & edit gambar (system_hints picture_v2) + unduh hasilnya
 *   - riwayat percakapan, daftar model, profil akun
 *
 * Pemakaian:
 *   const sesi = createWebSession({ cookieFile: 'data/chatgpt-cookies.txt' });
 *   const hasil = await sesi.chat('Halo');
 *   await sesi.chat('Lanjutkan', { conversationId: hasil.result.conversation_id });
 *
 * Cookie adalah kredensial: jangan commit ke repo.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_BASE_URL = 'https://chatgpt.com';
const DEFAULT_USER_AGENT =
   'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_STREAM_TIMEOUT_MS = 300_000;
const DEFAULT_RETRIES = 1;
const DEFAULT_MODEL = 'auto';
const MAX_POW_ITERATIONS = 500_000;
const SENTINEL_PREPARE_PREFIX = 'gAAAAAC';
const SENTINEL_PROOF_PREFIX = 'gAAAAAB';
const SENTINEL_PROOF_SUFFIX = '~S';

export const SENTINEL_HEADERS = {
   prepare: 'openai-sentinel-chat-requirements-prepare-token',
   requirements: 'openai-sentinel-chat-requirements-token',
   proof: 'openai-sentinel-proof-token',
   turnstile: 'openai-sentinel-turnstile-token',
};

export class ChatGptWebError extends Error {
   /**
    * @param {string} message
    * @param {{ code?: string, status?: number|null, cause?: unknown, details?: unknown }} [options]
    */
   constructor(message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = 'ChatGptWebError';
      this.code = options.code ?? 'CHATGPT_WEB_ERROR';
      this.status = options.status ?? null;
      this.details = options.details ?? null;
   }

   toJSON() {
      return { name: this.name, code: this.code, status: this.status, message: this.message };
   }
}

/* ------------------------------------------------------------------ utils */

function sleep(ms) {
   return new Promise((resolve) => setTimeout(resolve, ms));
}

function positiveNumber(value, fallback, name) {
   if (value == null) return fallback;
   const number = Number(value);
   if (!Number.isFinite(number) || number <= 0) throw new TypeError(`${name} harus angka positif`);
   return number;
}

function nonnegativeInteger(value, fallback, name) {
   if (value == null) return fallback;
   if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} harus bilangan bulat >= 0`);
   return value;
}

function normalizeBaseUrl(value) {
   let url;
   try {
      url = new URL(value || DEFAULT_BASE_URL);
   } catch {
      throw new TypeError(`baseUrl tidak valid: ${value}`);
   }
   if (url.protocol !== 'https:') throw new TypeError('baseUrl harus memakai HTTPS');
   return url;
}

function normalizePrompt(value) {
   if (typeof value !== 'string' || value.trim().length === 0) {
      throw new ChatGptWebError('Prompt chat wajib diisi', { code: 'CHATGPT_WEB_BAD_INPUT' });
   }
   return value;
}

function isExpired(cookie, now = Date.now()) {
   return Number.isFinite(cookie.expires) && cookie.expires > 0 && cookie.expires * 1000 <= now;
}

function normalizeDomain(value) {
   return String(value ?? '').trim().replace(/^\./, '').toLowerCase();
}

function domainMatches(cookie, host) {
   const domain = normalizeDomain(cookie.domain);
   if (!domain) return true;
   if (host === domain) return true;
   return cookie.includeSubdomains === true && host.endsWith(`.${domain}`);
}

function pathMatches(cookie, pathname) {
   const cookiePath = cookie.path || '/';
   if (cookiePath === '/') return true;
   if (pathname === cookiePath) return true;
   return pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`);
}

/* ------------------------------------------------------------ cookie jar */

const COOKIE_FILE_HEADER = [
   '# Netscape HTTP Cookie File',
   '# https://curl.se/docs/http-cookies.html',
   '# Dibuat oleh scrapers/chatgpt-web-toolkit.js — JANGAN di-commit.',
   '',
].join('\n');

/**
 * @typedef {object} Cookie
 * @property {string} name
 * @property {string} value
 * @property {string} domain
 * @property {boolean} includeSubdomains
 * @property {string} path
 * @property {boolean} secure
 * @property {number} expires epoch detik, 0 = sesi
 * @property {boolean} httpOnly
 */

/**
 * Parse file cookie format Netscape (curl / Cookie-Editor).
 * Baris `#HttpOnly_.domain` diperlakukan sebagai cookie httpOnly, bukan komentar.
 * @param {string} text
 * @returns {Cookie[]}
 */
export function parseNetscapeCookieFile(text) {
   const cookies = [];
   for (const rawLine of String(text ?? '').split(/\r?\n/)) {
      let line = rawLine;
      if (!line.trim()) continue;

      let httpOnly = false;
      if (line.startsWith('#HttpOnly_')) {
         httpOnly = true;
         line = line.slice('#HttpOnly_'.length);
      } else if (line.startsWith('#')) {
         continue;
      }

      const fields = line.split('\t');
      if (fields.length < 7) continue;

      const [domain, includeSubdomains, cookiePath, secure, expires, name, ...valueParts] = fields;
      if (!name) continue;
      cookies.push({
         name,
         value: valueParts.join('\t'),
         domain,
         includeSubdomains: String(includeSubdomains).toUpperCase() === 'TRUE',
         path: cookiePath || '/',
         secure: String(secure).toUpperCase() === 'TRUE',
         expires: Number(expires) || 0,
         httpOnly,
      });
   }
   return cookies;
}

/**
 * Parse header cookie sederhana: `a=1; b=2`.
 * @param {string} text
 * @param {{ domain?: string, expires?: number }} [defaults]
 * @returns {Cookie[]}
 */
export function parseCookieString(text, defaults = {}) {
   const cookies = [];
   for (const part of String(text ?? '').split(';')) {
      const separator = part.indexOf('=');
      if (separator <= 0) continue;
      const name = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();
      if (!name) continue;
      cookies.push({
         name,
         value,
         domain: defaults.domain ?? 'chatgpt.com',
         includeSubdomains: true,
         path: '/',
         secure: true,
         expires: defaults.expires ?? 0,
         httpOnly: false,
      });
   }
   return cookies;
}

/**
 * Tulis cookie jar ke format Netscape yang bisa dipakai ulang curl/browser.
 * @param {Cookie[]} cookies
 * @returns {string}
 */
export function formatNetscapeCookieFile(cookies) {
   const lines = cookies.map((cookie) => {
      const domain = cookie.domain || 'chatgpt.com';
      const prefix = cookie.httpOnly ? '#HttpOnly_' : '';
      return [
         `${prefix}${domain}`,
         cookie.includeSubdomains === false ? 'FALSE' : 'TRUE',
         cookie.path || '/',
         cookie.secure === false ? 'FALSE' : 'TRUE',
         Math.max(0, Math.trunc(cookie.expires ?? 0)),
         cookie.name,
         cookie.value,
      ].join('\t');
   });
   return `${COOKIE_FILE_HEADER}${lines.join('\n')}\n`;
}

export class WebCookieJar {
   /** @param {Cookie[]} [cookies] */
   constructor(cookies = []) {
      this.cookies = new Map();
      for (const cookie of cookies) this.set(cookie);
   }

   static key(cookie) {
      return `${normalizeDomain(cookie.domain)}|${cookie.path || '/'}|${cookie.name}`;
   }

   /** @param {Cookie} cookie */
   set(cookie) {
      if (!cookie?.name) return;
      if (isExpired(cookie)) {
         this.cookies.delete(WebCookieJar.key(cookie));
         return;
      }
      this.cookies.set(WebCookieJar.key(cookie), { ...cookie });
   }

   /** @param {string} name */
   get(name) {
      for (const cookie of this.cookies.values()) {
         if (cookie.name === name && !isExpired(cookie)) return cookie;
      }
      return null;
   }

   /** @param {string} name */
   delete(name) {
      for (const [key, cookie] of this.cookies) {
         if (cookie.name === name) this.cookies.delete(key);
      }
   }

   /** @param {string|URL} url */
   headerFor(url) {
      const parsed = new URL(String(url));
      const host = parsed.hostname.toLowerCase();
      const now = Date.now();
      const pairs = [];
      for (const cookie of this.cookies.values()) {
         if (isExpired(cookie, now)) continue;
         if (!domainMatches(cookie, host)) continue;
         if (!pathMatches(cookie, parsed.pathname)) continue;
         if (cookie.secure && parsed.protocol !== 'https:') continue;
         pairs.push(`${cookie.name}=${cookie.value}`);
      }
      return pairs.join('; ');
   }

   /**
    * Simpan Set-Cookie dari respons.
    * @param {Response} response
    * @param {string|URL} requestUrl
    */
   absorb(response, requestUrl) {
      const url = new URL(String(requestUrl));
      for (const raw of setCookiesFromResponse(response)) {
         const parsed = parseSetCookie(raw, url);
         if (parsed) this.set(parsed);
      }
   }

   /** @returns {Cookie[]} */
   toArray() {
      return [...this.cookies.values()];
   }

   toJSON() {
      return this.toArray();
   }

   toNetscape() {
      return formatNetscapeCookieFile(this.toArray());
   }
}

function setCookiesFromResponse(response) {
   if (typeof response.headers?.getSetCookie === 'function') return response.headers.getSetCookie();
   const value = response.headers?.get?.('set-cookie');
   if (!value) return [];
   return value.split(/,(?=\s*[^;,=\s]+=)/g).map((item) => item.trim());
}

function parseSetCookie(raw, url) {
   const segments = String(raw).split(';');
   const pair = segments.shift()?.trim() ?? '';
   const separator = pair.indexOf('=');
   if (separator <= 0) return null;

   const name = pair.slice(0, separator).trim();
   const value = pair.slice(separator + 1).trim();
   const attributes = new Map();
   for (const segment of segments) {
      const item = segment.trim();
      if (!item) continue;
      const index = item.indexOf('=');
      attributes.set(
         (index < 0 ? item : item.slice(0, index)).trim().toLowerCase(),
         index < 0 ? '' : item.slice(index + 1).trim(),
      );
   }

   const maxAge = Number(attributes.get('max-age'));
   if (Number.isFinite(maxAge) && attributes.has('max-age') && maxAge <= 0) {
      return { name, value: '', domain: attributes.get('domain') ?? url.hostname, path: attributes.get('path') ?? '/', expires: 1 };
   }

   const expiresRaw = attributes.get('expires');
   const expires = expiresRaw ? Math.floor(Date.parse(expiresRaw) / 1000) || 0 : 0;
   const domain = attributes.get('domain');

   return {
      name,
      value,
      domain: domain ?? url.hostname,
      includeSubdomains: Boolean(domain),
      path: attributes.get('path') ?? '/',
      secure: attributes.has('secure'),
      expires,
      httpOnly: attributes.has('httponly'),
   };
}

/* ---------------------------------------------------------- sentinel PoW */

/** Hash sentinel: FNV-1a 32-bit + tiga ronde avalanche, 8 digit hex. */
export function sentinelHash(input) {
   const text = String(input);
   let hash = 0x811c9dc5;
   for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x1000193) >>> 0;
   }
   hash ^= hash >>> 16;
   hash = Math.imul(hash, 0x85ebca6b) >>> 0;
   hash ^= hash >>> 13;
   hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
   hash ^= hash >>> 16;
   return (hash >>> 0).toString(16).padStart(8, '0');
}

const SCRIPT_CANDIDATES = [
   'https://chatgpt.com/cdn/assets/685809.dec86dcdc1.js',
   'https://chatgpt.com/cdn/assets/399565.a1117ca8b4.js',
];
const DOCUMENT_KEYS = ['cookie', 'domain', 'readyState', 'title', 'URL', 'charset', 'location'];
const WINDOW_KEYS = ['caches', 'crypto', 'fetch', 'indexedDB', 'localStorage', 'origin'];
const NAVIGATOR_KEYS = ['userAgent', 'language', 'hardwareConcurrency'];

function pick(list, random) {
   return list[Math.floor(random() * list.length)];
}

/**
 * 18 slot fingerprint browser yang di-hash klien web.
 * Slot 3 = counter PoW, slot 9 = durasi; keduanya diubah solver.
 * @param {string} userAgent
 * @param {() => number} [random]
 */
export function buildFingerprint(userAgent, random = Math.random) {
   const randomUUIDValue = randomUUID();
   return [
      2320,
      new Date().toString(),
      4294705152,
      0,
      userAgent,
      pick(SCRIPT_CANDIDATES, random),
      null,
      'en-US',
      'en-US,en',
      0,
      `${pick(NAVIGATOR_KEYS, random)}\u2212${userAgent}`,
      pick(DOCUMENT_KEYS, random),
      pick(WINDOW_KEYS, random),
      Math.round(performance.now()),
      randomUUIDValue,
      '',
      8,
      0,
   ];
}

function encodeFingerprint(slots) {
   return Buffer.from(JSON.stringify(slots), 'utf8').toString('base64');
}

/** Token header `gAAAAAC…` untuk chat-requirements/prepare. */
export function buildPrepareToken(userAgent) {
   const slots = buildFingerprint(userAgent);
   slots[3] = 1;
   slots[9] = 0;
   return `${SENTINEL_PREPARE_PREFIX}${encodeFingerprint(slots)}`;
}

/**
 * Selesaikan proof-of-work sentinel.
 * @param {{ seed: string, difficulty: string, userAgent?: string, maxIterations?: number }} options
 * @returns {string} token `gAAAAAB…~S`
 */
export function solveProofOfWork({ seed, difficulty, userAgent, maxIterations = MAX_POW_ITERATIONS }) {
   if (!seed || !difficulty) {
      throw new ChatGptWebError('Sentinel meminta proof-of-work tanpa seed/difficulty', {
         code: 'CHATGPT_WEB_SENTINEL',
      });
   }
   const slots = buildFingerprint(userAgent ?? DEFAULT_USER_AGENT);
   const started = performance.now();
   for (let counter = 0; counter < maxIterations; counter += 1) {
      slots[3] = counter;
      slots[9] = Math.round(performance.now() - started);
      const encoded = encodeFingerprint(slots);
      if (sentinelHash(`${seed}${encoded}`).slice(0, difficulty.length) <= difficulty) {
         return `${SENTINEL_PROOF_PREFIX}${encoded}${SENTINEL_PROOF_SUFFIX}`;
      }
   }
   throw new ChatGptWebError('Proof-of-work sentinel melewati batas iterasi', {
      code: 'CHATGPT_WEB_SENTINEL',
   });
}

/* --------------------------------------------------------------- helpers */

const MIME_BY_EXTENSION = {
   png: 'image/png',
   jpg: 'image/jpeg',
   jpeg: 'image/jpeg',
   webp: 'image/webp',
   gif: 'image/gif',
   pdf: 'application/pdf',
   txt: 'text/plain',
   md: 'text/markdown',
   csv: 'text/csv',
   json: 'application/json',
   doc: 'application/msword',
   docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
   xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
   zip: 'application/zip',
};

/** @param {string} fileName */
export function mimeTypeForName(fileName) {
   const extension = String(fileName).split('.').pop()?.toLowerCase() ?? '';
   return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
}

/**
 * Baca dimensi gambar dari header biner tanpa dependency.
 * @param {Buffer|Uint8Array} buffer
 * @returns {{ width: number, height: number } | null}
 */
export function imageSize(buffer) {
   if (!buffer || buffer.length < 10) return null;
   const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

   // PNG: 89 50 4E 47 0D 0A 1A 0A lalu IHDR
   if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
   }

   // GIF: GIF87a / GIF89a
   if (bytes.subarray(0, 6).toString('ascii').match(/^GIF8[79]a$/)) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
   }

   // WebP
   if (bytes.length >= 30 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
      const chunk = bytes.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X') {
         return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
      }
      if (chunk === 'VP8 ') {
         return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L') {
         const bits = bytes.readUInt32LE(21);
         return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
   }

   // JPEG: cari marker SOF0..SOF15
   if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < bytes.length) {
         if (bytes[offset] !== 0xff) {
            offset += 1;
            continue;
         }
         const marker = bytes[offset + 1];
         if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
         }
         const length = bytes.readUInt16BE(offset + 2);
         if (length <= 0) break;
         offset += 2 + length;
      }
   }

   return null;
}

function textFromParts(parts) {
   if (!Array.isArray(parts)) return '';
   return parts
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
}

function collectAssetPointers(message, into) {
   const parts = message?.content?.parts;
   if (!Array.isArray(parts)) return;
   for (const part of parts) {
      if (typeof part !== 'object' || !part) continue;
      const pointer = part.asset_pointer || part.asset_pointer_url;
      if (typeof pointer === 'string' && pointer.includes('://')) {
         into.set(pointer, {
            asset_pointer: pointer,
            file_id: pointer.replace(/^[a-z-]+:\/\//i, ''),
            width: part.width ?? null,
            height: part.height ?? null,
            size_bytes: part.size_bytes ?? part.file_size ?? null,
            message_id: message.id ?? null,
            author: message.author?.name ?? message.author?.role ?? null,
         });
      }
   }
}

function imageAttachments(attachments) {
   return (attachments ?? []).filter((item) => String(item.mime_type ?? item.mimeType ?? '').startsWith('image/'));
}

function buildUserMessage({ prompt, attachments = [], systemHints = [] }) {
   const images = imageAttachments(attachments);
   const parts = [];
   for (const image of images) {
      parts.push({
         content_type: 'image_asset_pointer',
         asset_pointer: `file-service://${image.file_id ?? image.id}`,
         width: image.width ?? null,
         height: image.height ?? null,
         size_bytes: image.size_bytes ?? image.size ?? null,
      });
   }
   parts.push(prompt);

   const metadata = { system_hints: systemHints };
   if (attachments.length > 0) {
      metadata.attachments = attachments.map((item) => ({
         id: item.file_id ?? item.id,
         name: item.name ?? item.file_name ?? 'lampiran',
         mime_type: item.mime_type ?? item.mimeType ?? 'application/octet-stream',
         size: item.size_bytes ?? item.size ?? 0,
         ...(item.width ? { width: item.width } : {}),
         ...(item.height ? { height: item.height } : {}),
      }));
   }

   return {
      id: randomUUID(),
      author: { role: 'user' },
      content: {
         content_type: images.length > 0 ? 'multimodal_text' : 'text',
         parts,
      },
      ...(attachments.length > 0 ? { metadata } : { metadata: { system_hints: systemHints } }),
   };
}

/* ------------------------------------------------------------------- SSE */

export class WebSseParser {
   constructor() {
      this.buffer = '';
   }

   *push(chunk) {
      this.buffer += String(chunk).replace(/\r\n/g, '\n');
      let boundary = this.buffer.indexOf('\n\n');
      while (boundary >= 0) {
         const block = this.buffer.slice(0, boundary);
         this.buffer = this.buffer.slice(boundary + 2);
         const event = parseSseBlock(block);
         if (event) yield event;
         boundary = this.buffer.indexOf('\n\n');
      }
   }

   *flush() {
      const block = this.buffer.trim();
      this.buffer = '';
      if (!block) return;
      const event = parseSseBlock(block);
      if (event) yield event;
   }
}

function parseSseBlock(block) {
   let event = 'message';
   const data = [];
   for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
   }
   if (data.length === 0) return null;
   return { event, data: data.join('\n') };
}

function setAssistant(state, message) {
   if (!message?.id || message?.author?.role === 'user') return '';
   state.messages.set(message.id, message);
   if (message.author?.role === 'assistant') {
      state.activeAssistantId = message.id;
      state.activeAssistant = message;
   }
   collectAssetPointers(message, state.assets);
   const text = textFromParts(message.content?.parts);
   if (text && message.author?.role === 'assistant') {
      state.text = text;
      return '';
   }
   return '';
}

function applyOperation(state, operation) {
   if (!operation || typeof operation !== 'object') return '';
   const path = String(operation.p ?? '');
   if (operation.o === 'add' && operation.v?.message) return setAssistant(state, operation.v.message);
   if (operation.o === 'replace' && operation.v?.message) return setAssistant(state, operation.v.message);
   if (path === '/message/content/parts' && Array.isArray(operation.v) && state.activeAssistant) {
      state.activeAssistant.content ??= { content_type: 'text', parts: [] };
      state.activeAssistant.content.parts = operation.v;
      return '';
   }

   const match = path.match(/^\/message\/content\/parts\/(\d+)$/);
   if (!match || !state.activeAssistant) return '';
   const index = Number(match[1]);
   const message = state.activeAssistant;
   message.content ??= { content_type: 'text', parts: [] };
   message.content.parts ??= [];
   const previous = typeof message.content.parts[index] === 'string' ? message.content.parts[index] : '';
   const value = operation.v;

   if (operation.o === 'append') {
      const append = typeof value === 'string' ? value : String(value ?? '');
      message.content.parts[index] = previous + append;
      state.text += append;
      return append;
   }
   if (operation.o === 'replace' || operation.o === 'add') {
      message.content.parts[index] = typeof value === 'string' ? value : String(value ?? '');
   }
   return '';
}

function processWebEvent(event, state) {
   if (!event?.data || event.data.trim() === '[DONE]') return '';
   let data;
   try {
      data = JSON.parse(event.data);
   } catch {
      return '';
   }
   if (!data || typeof data !== 'object') return '';
   if (Array.isArray(data)) return '';

   if (data.conversation_id) state.conversationId = data.conversation_id;
   if (data.type === 'title_generation' && data.title) state.title = data.title;
   if (data.type === 'message_stream_complete') state.streamComplete = true;
   if (data.type === 'conversation_detail_metadata' && data.title) state.title = data.title;
   if (data.error) {
      throw new ChatGptWebError(String(data.error?.message ?? data.error), {
         code: 'CHATGPT_WEB_STREAM_ERROR',
         details: { error: data.error },
      });
   }

   if (data.message) return setAssistant(state, data.message);
   if (data.v?.message) return setAssistant(state, data.v.message);
   if (Array.isArray(data.v)) {
      let delta = '';
      for (const operation of data.v) delta += applyOperation(state, operation);
      return delta;
   }
   if (data.p !== undefined && data.o !== undefined) return applyOperation(state, data);
   return '';
}

/* --------------------------------------------------------------- session */

export class ChatGptWebSession {
   constructor(options = {}) {
      this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
      if (typeof this.fetchImpl !== 'function') throw new TypeError('fetch tidak tersedia di runtime ini');
      this.baseUrl = normalizeBaseUrl(options.baseUrl);
      this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
      this.locale = options.locale ?? 'en-US';
      this.timeoutMs = positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
      this.streamTimeoutMs = positiveNumber(options.streamTimeoutMs, DEFAULT_STREAM_TIMEOUT_MS, 'streamTimeoutMs');
      this.retries = nonnegativeInteger(options.retries, DEFAULT_RETRIES, 'retries');
      this.retryDelayMs = positiveNumber(options.retryDelayMs, 1000, 'retryDelayMs');
      this.cookieFile = options.cookieFile ?? null;
      this.sessionFile = options.sessionFile ?? null;
      this.saveCookies = options.saveCookies ?? Boolean(this.cookieFile);
      this.timezoneOffsetMin = Number.isFinite(options.timezoneOffsetMin)
         ? options.timezoneOffsetMin
         : new Date().getTimezoneOffset();

      this.cookies = new WebCookieJar();
      if (Array.isArray(options.cookies)) this.cookies = new WebCookieJar(options.cookies);
      else if (typeof options.cookies === 'string') this.cookies = new WebCookieJar(parseCookieString(options.cookies));

      this.accessToken = options.accessToken ?? null;
      this.accessTokenExpires = Number(options.accessTokenExpires) || 0;
      this.accountId = options.accountId ?? null;
      this.profile = null;
      this.buildId = options.clientVersion ?? null;
      this.conversationId = options.conversationId ?? null;
      this.parentMessageId = options.parentMessageId ?? null;
      this.lastResult = null;
      this.sentinel = null;
      this._initialized = false;
      this._models = null;
   }

   /**
    * Muat sesi dari cookie file (Netscape) + state percakapan terakhir.
    * @param {{ cookieFile?: string, sessionFile?: string, fetchImpl?: typeof fetch } & Record<string, any>} options
    */
   static async load(options = {}) {
      const session = new ChatGptWebSession(options);
      if (options.cookieFile) {
         let text = '';
         try {
            text = await readFile(options.cookieFile, 'utf8');
         } catch (error) {
            throw new ChatGptWebError(`Cookie file tidak bisa dibaca: ${options.cookieFile}`, {
               code: 'CHATGPT_WEB_COOKIE_MISSING',
               cause: error,
            });
         }
         session.cookies = new WebCookieJar(parseNetscapeCookieFile(text));
         if (session.cookies.toArray().length === 0) {
            throw new ChatGptWebError('Cookie file tidak berisi cookie Netscape yang valid', {
               code: 'CHATGPT_WEB_COOKIE_MISSING',
            });
         }
      }
      if (options.sessionFile) {
         try {
            const state = JSON.parse(await readFile(options.sessionFile, 'utf8'));
            session.conversationId = options.conversationId ?? state.conversation_id ?? null;
            session.parentMessageId = state.parent_message_id ?? null;
         } catch {
            /* state belum ada, mulai sesi baru */
         }
      }
      return session;
   }

   /** Simpan cookie hasil rotasi + state percakapan. */
   async save() {
      if (this.saveCookies && this.cookieFile) {
         await mkdir(path.dirname(path.resolve(this.cookieFile)), { recursive: true });
         await writeFile(this.cookieFile, this.cookies.toNetscape(), 'utf8');
      }
      if (this.sessionFile) {
         await mkdir(path.dirname(path.resolve(this.sessionFile)), { recursive: true });
         await writeFile(
            this.sessionFile,
            `${JSON.stringify(
               {
                  conversation_id: this.conversationId,
                  parent_message_id: this.parentMessageId,
                  account_id: this.accountId,
               },
               null,
               2,
            )}\n`,
            'utf8',
         );
      }
   }

   _deviceId() {
      const cookie = this.cookies.get('oai-did');
      if (cookie?.value) return cookie.value;
      const deviceId = randomUUID();
      this.cookies.set({
         name: 'oai-did',
         value: deviceId,
         domain: 'chatgpt.com',
         includeSubdomains: true,
         path: '/',
         secure: true,
         expires: Math.floor(Date.now() / 1000) + 365 * 24 * 3600,
         httpOnly: false,
      });
      return deviceId;
   }

   _headers(pathname, { accept = 'application/json', json = false, auth = true } = {}) {
      const cookie = this.cookies.headerFor(new URL(pathname, this.baseUrl));
      return {
         'user-agent': this.userAgent,
         accept,
         'accept-language': `${this.locale},en;q=0.9`,
         ...(json ? { 'content-type': 'application/json' } : {}),
         origin: this.baseUrl.origin,
         referer: `${this.baseUrl.origin}/`,
         'sec-fetch-site': 'same-origin',
         'sec-fetch-mode': 'cors',
         'sec-fetch-dest': 'empty',
         'x-openai-target-path': pathname,
         'x-openai-target-route': pathname,
         'oai-language': this.locale,
         'oai-device-id': this._deviceId(),
         ...(this.buildId ? { 'oai-client-version': this.buildId, 'oai-client-build-number': this.buildId } : {}),
         ...(auth && this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {}),
         ...(auth && this.accountId ? { 'chatgpt-account-id': this.accountId } : {}),
         ...(cookie ? { cookie } : {}),
      };
   }

   async _raw(url, options = {}) {
      const method = options.method ?? 'GET';
      const timeoutMs = positiveNumber(options.timeoutMs, this.timeoutMs, 'timeoutMs');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`Timeout ${timeoutMs}ms`)), timeoutMs);
      const onAbort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener?.('abort', onAbort, { once: true });
      if (options.signal?.aborted) onAbort();

      try {
         return await this.fetchImpl(url, {
            method,
            headers: { ...(options.headers ?? {}) },
            body: options.body,
            redirect: 'follow',
            signal: controller.signal,
         });
      } catch (error) {
         if (error instanceof ChatGptWebError) throw error;
         throw new ChatGptWebError(`Gagal menghubungi ChatGPT: ${error?.message ?? error}`, {
            code: error?.name === 'AbortError' ? 'CHATGPT_WEB_TIMEOUT' : 'CHATGPT_WEB_NETWORK',
            cause: error,
         });
      } finally {
         clearTimeout(timer);
         options.signal?.removeEventListener?.('abort', onAbort);
      }
   }

   async _request(pathname, options = {}) {
      const url = new URL(pathname, this.baseUrl);
      if (url.origin !== this.baseUrl.origin) throw new ChatGptWebError('Endpoint ChatGPT tidak valid', { code: 'CHATGPT_WEB_BAD_URL' });
      const method = options.method ?? 'GET';
      const retries = options.retries ?? this.retries;
      let lastError = null;

      for (let attempt = 0; attempt <= retries; attempt += 1) {
         try {
            const response = await this._raw(url, {
               method,
               headers: {
                  ...this._headers(url.pathname + url.search, { accept: options.accept, json: options.body !== undefined, auth: options.auth }),
                  ...options.headers,
               },
               body: options.body === undefined ? undefined : JSON.stringify(options.body),
               timeoutMs: options.timeoutMs,
               signal: options.signal,
            });
            this.cookies.absorb(response, url);
            if (response.ok) return response;

            const text = await response.text().catch(() => '');
            const error = errorFromResponse(response, text);
            if (attempt < retries && (response.status === 429 || response.status >= 500)) {
               await sleep(retryAfterMs(response) ?? this.retryDelayMs * (attempt + 1));
               continue;
            }
            throw error;
         } catch (error) {
            lastError = error instanceof ChatGptWebError ? error : new ChatGptWebError(String(error?.message ?? error), { cause: error });
            if (error?.status || attempt >= retries) throw lastError;
            await sleep(this.retryDelayMs * (attempt + 1));
         }
      }
      throw lastError;
   }

   async _json(pathname, options = {}) {
      const response = await this._request(pathname, options);
      const text = await response.text();
      try {
         return { response, data: JSON.parse(text) };
      } catch (error) {
         throw new ChatGptWebError(`Respons JSON tidak valid dari ${pathname}`, {
            code: 'CHATGPT_WEB_BAD_JSON',
            status: response.status,
            cause: error,
            details: { body: text.slice(0, 500) },
         });
      }
   }

   async _ensureBuildId() {
      if (this.buildId) return this.buildId;
      try {
         const response = await this._raw(new URL('/', this.baseUrl), {
            headers: { 'user-agent': this.userAgent, accept: 'text/html' },
            timeoutMs: this.timeoutMs,
         });
         this.cookies.absorb(response, new URL('/', this.baseUrl));
         const html = await response.text();
         this.buildId = /data-build="([^"]+)"/.exec(html)?.[1] ?? null;
      } catch {
         this.buildId = null;
      }
      return this.buildId;
   }

   async _ensureAuth() {
      if (this.accessToken && (!this.accessTokenExpires || this.accessTokenExpires * 1000 > Date.now())) {
         return this.accessToken;
      }
      await this._ensureBuildId();
      const { data } = await this._json('/api/auth/session', { auth: false });
      if (data?.accessToken) {
         this.accessToken = data.accessToken;
         this.accessTokenExpires = Math.floor((Date.parse(data.expires) || 0) / 1000);
         this.accountId = data.account?.id ?? data.account_id ?? this.accountId;
         this.profile = data.user ? { ...data.user, plan_type: data.account?.planType ?? null } : this.profile;
         return this.accessToken;
      }
      throw new ChatGptWebError(
         `Cookie tidak lagi login (GET /api/auth/session kosong). Ekspor ulang cookie '__Secure-next-auth.session-token' dari browser, lalu ulangi.`,
         { code: 'CHATGPT_WEB_UNAUTHORIZED', status: 401 },
      );
   }

   async getProfile() {
      if (this._initialized && this.profile) return this.profile;
      await this._ensureAuth();
      const { data } = await this._json('/backend-api/me');
      this.profile = { ...(this.profile ?? {}), ...data };
      this._initialized = true;
      return this.profile;
   }

   async getModels() {
      if (this._models) return this._models;
      await this._ensureAuth();
      const { data } = await this._json('/backend-api/models?history_and_training_disabled=false');
      this._models = data;
      return data;
   }

   async listModels() {
      const data = await this.getModels();
      return {
         status: 200,
         success: true,
         message: 'Daftar model akun berhasil diambil',
         source: 'chatgpt-web',
         result: {
            title: data?.title ?? null,
            default_model_slug: data?.default_model_slug ?? null,
            models: Array.isArray(data?.models)
               ? data.models.map((model) => ({
                    slug: model.slug,
                    title: model.title,
                    description: model.description ?? null,
                    max_tokens: model.max_tokens ?? null,
                    reasoning_type: model.reasoning_type ?? null,
                 }))
               : [],
         },
      };
   }

   async listConversations(options = {}) {
      await this._ensureAuth();
      const limit = Math.min(100, Math.max(1, Number(options.limit) || 20));
      const offset = Math.max(0, Number(options.offset) || 0);
      const { data } = await this._json(`/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`);
      return {
         status: 200,
         success: true,
         message: 'Riwayat percakapan berhasil diambil',
         source: 'chatgpt-web',
         result: {
            total: data?.total ?? null,
            items: (data?.items ?? []).map((item) => ({
               id: item.id,
               title: item.title,
               create_time: item.create_time ?? null,
               update_time: item.update_time ?? null,
            })),
         },
      };
   }

   async getConversation(conversationId) {
      await this._ensureAuth();
      const id = conversationId ?? this.conversationId;
      if (!id) throw new ChatGptWebError('conversation_id wajib diisi', { code: 'CHATGPT_WEB_BAD_INPUT' });
      const { data } = await this._json(`/backend-api/conversation/${encodeURIComponent(id)}`);
      const nodes = Object.values(data?.mapping ?? {});
      const messages = nodes
         .map((node) => node?.message)
         .filter(Boolean)
         .map((message) => ({
            id: message.id,
            role: message.author?.role ?? null,
            name: message.author?.name ?? null,
            text: textFromParts(message.content?.parts),
            parts: message.content?.parts ?? [],
            create_time: message.create_time ?? null,
         }))
         .sort((left, right) => (left.create_time ?? 0) - (right.create_time ?? 0));

      const assets = new Map();
      for (const message of nodes.map((node) => node?.message).filter(Boolean)) collectAssetPointers(message, assets);

      return {
         status: 200,
         success: true,
         message: 'Detail percakapan berhasil diambil',
         source: 'chatgpt-web',
         result: {
            conversation_id: data?.conversation_id ?? id,
            title: data?.title ?? null,
            create_time: data?.create_time ?? null,
            update_time: data?.update_time ?? null,
            current_node: data?.current_node ?? null,
            messages,
            images: [...assets.values()],
         },
      };
   }

   async _sentinelHeaders() {
      await this._ensureBuildId();
      const base = { authorization: `Bearer ${this.accessToken}` };
      let requirements = null;
      let prepareToken = null;

      try {
         const prepared = await this._json('/backend-api/sentinel/chat-requirements/prepare', {
            method: 'POST',
            body: {},
            headers: { ...base, [SENTINEL_HEADERS.prepare]: buildPrepareToken(this.userAgent) },
         });
         prepareToken = prepared.data?.prepare_token ?? null;
         if (prepareToken) {
            const result = await this._json('/backend-api/sentinel/chat-requirements', {
               method: 'POST',
               body: {},
               headers: { ...base, [SENTINEL_HEADERS.prepare]: prepareToken },
            });
            requirements = result.data;
         }
      } catch {
         requirements = null;
      }

      if (!requirements?.token) {
         const { data } = await this._json('/backend-api/sentinel/chat-requirements', {
            method: 'POST',
            body: { p: buildPrepareToken(this.userAgent) },
            headers: base,
         });
         requirements = data;
      }

      if (!requirements?.token) {
         throw new ChatGptWebError('Sentinel tidak memberikan chat requirements token', {
            code: 'CHATGPT_WEB_SENTINEL',
         });
      }

      const headers = {
         [SENTINEL_HEADERS.requirements]: requirements.token,
      };
      if (prepareToken) headers[SENTINEL_HEADERS.prepare] = prepareToken;
      const pow = requirements.proofofwork;
      if (pow?.required && pow.seed && pow.difficulty) {
         headers[SENTINEL_HEADERS.proof] = solveProofOfWork({
            seed: pow.seed,
            difficulty: pow.difficulty,
            userAgent: this.userAgent,
         });
      }

      this.sentinel = {
         token: requirements.token,
         prepare_token: prepareToken,
         proof_required: Boolean(pow?.required),
         turnstile_required: Boolean(requirements.turnstile?.required),
      };
      return headers;
   }

   async _prepareConduit({ model, systemHints, attachments, turnTraceId }) {
      try {
         const { data } = await this._json('/backend-api/f/conversation/prepare', {
            method: 'POST',
            body: {
               model,
               system_hints: systemHints,
               timezone_offset_min: this.timezoneOffsetMin,
               conversation_id: this.conversationId ?? null,
               ...(this.parentMessageId ? { parent_message_id: this.parentMessageId } : {}),
               ...(attachments.length > 0 ? { attachments: attachments.map((item) => item.file_id ?? item.id) } : {}),
            },
            headers: { 'x-oai-turn-trace-id': turnTraceId, 'x-oai-mcp-form-version': '2' },
         });
         return data?.conduit_token ?? null;
      } catch {
         return null;
      }
   }

   _conversationBody({ prompt, model, attachments, systemHints }) {
      const body = {
         action: 'next',
         messages: [buildUserMessage({ prompt, attachments, systemHints })],
         parent_message_id: this.parentMessageId ?? '00000000-0000-0000-0000-000000000000',
         model,
         timezone_offset_min: this.timezoneOffsetMin,
         history_and_training_disabled: false,
         conversation_mode: { kind: 'primary_assistant' },
         force_paragen: false,
         force_rate_limit: false,
         force_use_sse: true,
         reset_rate_limits: false,
         websocket_request_id: randomUUID(),
         system_hints: systemHints,
         supported_encodings: ['v1'],
         supports_buffering: true,
      };
      if (this.conversationId) body.conversation_id = this.conversationId;
      return body;
   }

   async *stream(prompt, options = {}) {
      const textPrompt = normalizePrompt(prompt);
      const model = options.model ?? DEFAULT_MODEL;
      const systemHints = options.systemHints ?? [];
      const attachments = options.attachments ?? [];
      const startedAt = Date.now();
      const turnTraceId = randomUUID();

      await this._ensureAuth();
      if (options.conversationId !== undefined) {
         this.conversationId = options.conversationId ?? null;
         this.parentMessageId = options.parentMessageId ?? null;
      }

      const sentinelHeaders = await this._sentinelHeaders();
      const target = options.endpoint ?? '/backend-api/conversation';
      let response = await this._request(target, {
         method: 'POST',
         body: this._conversationBody({ prompt: textPrompt, model, attachments, systemHints }),
         accept: 'text/event-stream',
         timeoutMs: options.streamTimeoutMs ?? this.streamTimeoutMs,
         retries: 0,
         signal: options.signal,
         headers: sentinelHeaders,
      });

      if (response.status === 404 && target === '/backend-api/conversation') {
         const conduitToken = await this._prepareConduit({ model, systemHints, attachments, turnTraceId });
         response = await this._request('/backend-api/f/conversation', {
            method: 'POST',
            body: this._conversationBody({ prompt: textPrompt, model, attachments, systemHints }),
            accept: 'text/event-stream',
            timeoutMs: options.streamTimeoutMs ?? this.streamTimeoutMs,
            retries: 0,
            signal: options.signal,
            headers: {
               ...sentinelHeaders,
               'x-oai-turn-trace-id': turnTraceId,
               ...(conduitToken ? { 'x-conduit-token': conduitToken } : {}),
            },
         });
      }

      const state = {
         conversationId: this.conversationId,
         messages: new Map(),
         activeAssistantId: null,
         activeAssistant: null,
         text: '',
         title: null,
         assets: new Map(),
         streamComplete: false,
      };
      let chunks = 0;
      const parser = new WebSseParser();
      const decoder = new TextDecoder();

      if (!response.body) throw new ChatGptWebError('Respons stream ChatGPT kosong', { code: 'CHATGPT_WEB_EMPTY_STREAM' });

      const emit = function* (text) {
         for (const event of parser.push(text)) {
            const delta = processWebEvent(event, state);
            if (delta) {
               chunks += 1;
               yield { type: 'delta', text: delta, full_text: state.text, conversation_id: state.conversationId };
            }
         }
      };

      try {
         for await (const bytes of response.body) {
            yield* emit(decoder.decode(bytes, { stream: true }));
         }
         yield* emit(decoder.decode());
         for (const event of parser.flush()) {
            const delta = processWebEvent(event, state);
            if (delta) {
               chunks += 1;
               yield { type: 'delta', text: delta, full_text: state.text, conversation_id: state.conversationId };
            }
         }
      } catch (error) {
         throw error instanceof ChatGptWebError
            ? error
            : new ChatGptWebError(`Stream ChatGPT gagal: ${error?.message ?? error}`, {
                 code: 'CHATGPT_WEB_STREAM_ERROR',
                 cause: error,
              });
      }

      const message =
         state.activeAssistant ?? [...state.messages.values()].find((item) => item?.author?.role === 'assistant') ?? null;
      const text = textFromParts(message?.content?.parts) || state.text;
      if (!text && state.assets.size === 0) {
         throw new ChatGptWebError('Stream selesai tanpa teks/gambar asisten', {
            code: 'CHATGPT_WEB_EMPTY_RESPONSE',
            details: { conversationId: state.conversationId },
         });
      }

      this.conversationId = state.conversationId ?? this.conversationId;
      this.parentMessageId = message?.id ?? this.parentMessageId;

      const envelope = {
         status: 200,
         success: true,
         message: options.imageGeneration ? 'Permintaan gambar berhasil diproses' : 'Chat berhasil diproses',
         source: 'chatgpt-web',
         result: {
            conversation_id: this.conversationId ?? null,
            message_id: message?.id ?? null,
            parent_message_id: this.parentMessageId ?? null,
            text,
            model,
            model_slug: message?.metadata?.resolved_model_slug ?? message?.metadata?.model_slug ?? null,
            plan_type: this.profile?.plan_type ?? null,
            title: state.title ?? null,
            images: [...state.assets.values()],
            attachments: attachments.map((item) => ({
               file_id: item.file_id ?? item.id ?? null,
               name: item.name ?? null,
               mime_type: item.mime_type ?? null,
               size_bytes: item.size_bytes ?? item.size ?? null,
            })),
            streamed: true,
            chunks,
            duration_ms: Date.now() - startedAt,
         },
      };

      this.lastResult = envelope;
      yield { type: 'done', result: envelope };
   }

   async chat(prompt, options = {}) {
      let envelope = null;
      for await (const event of this.stream(prompt, options)) {
         if (event.type === 'delta') await options.onDelta?.(event);
         else if (event.type === 'done') envelope = event.result;
      }
      if (!envelope) throw new ChatGptWebError('Stream selesai tanpa hasil', { code: 'CHATGPT_WEB_EMPTY_RESPONSE' });
      if (options.save !== false) await this.save();
      return envelope;
   }

   /**
    * Unggah satu file/gambar ke file-service ChatGPT.
    * @param {Buffer|Uint8Array|string|{ data?: Buffer|Uint8Array, path?: string, name?: string, mimeType?: string }} input
    * @param {{ name?: string, mimeType?: string, useCase?: string }} [options]
    */
   async uploadFile(input, options = {}) {
      await this._ensureAuth();
      const file = await normalizeUploadInput(input, options);
      const useCase = options.useCase ?? 'multimodal';
      const size = imageSize(file.data);

      const createBody = {
         file_name: file.name,
         file_size: file.data.length,
         mime_type: file.mimeType,
         use_case: useCase,
         ...(size ? { width: size.width, height: size.height } : {}),
      };

      let metadata;
      try {
         const { data } = await this._json('/backend-api/files', { method: 'POST', body: createBody });
         metadata = data;
      } catch (error) {
         throw new ChatGptWebError(`Gagal meminta slot unggah: ${error?.message ?? error}`, {
            code: error?.code ?? 'CHATGPT_WEB_UPLOAD',
            status: error?.status ?? null,
            cause: error,
         });
      }

      const uploadUrl = metadata?.upload_url;
      const fileId = metadata?.file_id;
      if (!uploadUrl || !fileId) {
         throw new ChatGptWebError('Metadata unggah ChatGPT tidak lengkap (upload_url/file_id)', {
            code: 'CHATGPT_WEB_UPLOAD',
            details: { metadata },
         });
      }

      const put = await this._raw(uploadUrl, {
         method: 'PUT',
         headers: {
            'content-type': file.mimeType,
            'x-ms-blob-type': 'BlockBlob',
            'x-ms-version': '2020-04-08',
            origin: this.baseUrl.origin,
            referer: `${this.baseUrl.origin}/`,
            'user-agent': this.userAgent,
            accept: 'application/json, text/plain, */*',
         },
         body: file.data,
         timeoutMs: Math.max(this.timeoutMs, 120_000),
      });
      if (!put.ok) {
         const text = await put.text().catch(() => '');
         throw new ChatGptWebError(`Unggah blob gagal (HTTP ${put.status})`, {
            code: 'CHATGPT_WEB_UPLOAD',
            status: put.status,
            details: { body: text.slice(0, 500) },
         });
      }

      const { data: finalized } = await this._json(`/backend-api/files/${encodeURIComponent(fileId)}/uploaded`, {
         method: 'POST',
         body: {},
      });

      const result = {
         file_id: fileId,
         name: finalized?.file_name ?? file.name,
         mime_type: finalized?.mime_type ?? file.mimeType,
         size_bytes: finalizedSize(finalized) ?? file.data.length,
         width: finalized?.width ?? size?.width ?? null,
         height: finalized?.height ?? size?.height ?? null,
         download_url: finalized?.download_url ?? null,
         status: finalized?.status ?? null,
      };

      return {
         status: 200,
         success: true,
         message: 'File berhasil diunggah',
         source: 'chatgpt-web',
         result,
      };
   }

   /**
    * Unduh file hasil (gambar/dokumen) dari file-service.
    * @param {string} fileId
    * @param {{ outputPath?: string }} [options]
    */
   async downloadFile(fileId, options = {}) {
      await this._ensureAuth();
      const id = String(fileId).replace(/^[a-z-]+:\/\//i, '');
      const { data } = await this._json(`/backend-api/files/${encodeURIComponent(id)}/download`);
      if (!data?.download_url) {
         throw new ChatGptWebError('Respons download tidak memuat download_url', {
            code: 'CHATGPT_WEB_DOWNLOAD',
            details: { data },
         });
      }

      const response = await this._raw(data.download_url, {
         headers: { 'user-agent': this.userAgent, accept: '*/*' },
         timeoutMs: Math.max(this.timeoutMs, 120_000),
      });
      if (!response.ok) {
         throw new ChatGptWebError(`Unduhan file gagal (HTTP ${response.status})`, {
            code: 'CHATGPT_WEB_DOWNLOAD',
            status: response.status,
         });
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const fileName = data.file_name ?? `${id}.bin`;
      const result = {
         file_id: id,
         file_name: fileName,
         mime_type: data.mime_type ?? response.headers?.get?.('content-type') ?? null,
         size_bytes: buffer.length,
         download_url: data.download_url,
      };
      if (options.outputPath) {
         await mkdir(path.dirname(path.resolve(options.outputPath)), { recursive: true });
         await writeFile(options.outputPath, buffer);
         result.path = options.outputPath;
      } else {
         result.data = buffer;
      }
      return {
         status: 200,
         success: true,
         message: 'File berhasil diunduh',
         source: 'chatgpt-web',
         result,
      };
   }

   /**
    * Chat dengan lampiran file/gambar.
    * @param {string} prompt
    * @param {Array<any>} files
    * @param {Record<string, any>} [options]
    */
   async chatWithFiles(prompt, files, options = {}) {
      const attachments = [];
      for (const file of files ?? []) {
         const uploaded = await this.uploadFile(file);
         attachments.push(uploaded.result);
      }
      return this.chat(prompt, { ...options, attachments });
   }

   /**
    * Buat gambar dari prompt lalu unduh hasilnya bila `outputPath` diisi.
    * @param {string} prompt
    * @param {{ model?: string, outputPath?: string, outputDir?: string, resolveImages?: boolean }} [options]
    */
   async generateImage(prompt, options = {}) {
      const envelope = await this.chat(prompt, {
         ...options,
         model: options.model ?? DEFAULT_MODEL,
         systemHints: options.systemHints ?? ['picture_v2'],
         imageGeneration: true,
      });

      const images = await this._resolveImages(envelope.result.images, {
         conversationId: envelope.result.conversation_id,
         outputPath: options.outputPath,
         outputDir: options.outputDir,
         resolveImages: options.resolveImages !== false,
      });
      envelope.result.images = images;
      envelope.result.image_paths = images.filter((image) => image.path).map((image) => image.path);
      return envelope;
   }

   /**
    * Edit/varian gambar: unggah gambar acuan lalu kirim sebagai image_asset_pointer.
    * @param {string} prompt
    * @param {Buffer|Uint8Array|string|{ data?: any, path?: string, name?: string }} image
    * @param {{ model?: string, outputPath?: string, resolveImages?: boolean }} [options]
    */
   async editImage(prompt, image, options = {}) {
      const uploaded = await this.uploadFile(image, { name: options.name, useCase: 'multimodal' });
      const envelope = await this.chat(prompt, {
         ...options,
         model: options.model ?? DEFAULT_MODEL,
         attachments: [uploaded.result],
         systemHints: options.systemHints ?? ['picture_v2'],
         imageGeneration: true,
      });

      const images = await this._resolveImages(envelope.result.images, {
         conversationId: envelope.result.conversation_id,
         outputPath: options.outputPath,
         outputDir: options.outputDir,
         resolveImages: options.resolveImages !== false,
      });
      envelope.result.images = images;
      envelope.result.image_paths = images.filter((item) => item.path).map((item) => item.path);
      envelope.result.source_image = uploaded.result;
      return envelope;
   }

   async _resolveImages(initial, { conversationId, outputPath, outputDir, resolveImages }) {
      const assets = new Map();
      for (const asset of initial ?? []) assets.set(asset.asset_pointer, { ...asset });

      if (conversationId) {
         for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
               const detail = await this.getConversation(conversationId);
               for (const asset of detail.result.images) {
                  const existing = assets.get(asset.asset_pointer);
                  if (!existing) assets.set(asset.asset_pointer, { ...asset });
               }
               break;
            } catch {
               await sleep(this.retryDelayMs);
            }
         }
      }

      const images = [...assets.values()].filter((asset) => asset.file_id);
      if (!resolveImages) return images;

      for (const [index, image] of images.entries()) {
         try {
            const targetPath = outputPath ?? (outputDir ? path.join(outputDir, image.file_id) : undefined);
            const download = await this.downloadFile(image.file_id, { outputPath: targetPath });
            image.download_url = download.result.download_url;
            image.file_name = download.result.file_name;
            image.mime_type = download.result.mime_type;
            image.size_bytes = download.result.size_bytes;
            if (download.result.path) image.path = download.result.path;
            else delete image.data;
            if (outputDir && !image.path) image.path = path.join(outputDir, image.file_name ?? `${index}.png`);
         } catch (error) {
            image.error = String(error?.message ?? error);
         }
      }

      return images;
   }
}

function finalizedSize(finalized) {
   return finalized?.size_bytes ?? finalized?.bytes ?? null;
}

function errorFromResponse(response, text) {
   let message = `ChatGPT mengembalikan HTTP ${response.status}`;
   try {
      const data = JSON.parse(text);
      message = data?.detail || data?.message || data?.error?.message || data?.error || message;
   } catch {
      if (text?.trim()) message = text.trim().slice(0, 400);
   }
   const code =
      response.status === 401 || response.status === 403
         ? 'CHATGPT_WEB_UNAUTHORIZED'
         : response.status === 429
            ? 'CHATGPT_WEB_LIMIT'
            : 'CHATGPT_WEB_HTTP';
   return new ChatGptWebError(message, { code, status: response.status, details: { body: text?.slice?.(0, 800) ?? null } });
}

function retryAfterMs(response) {
   const raw = response.headers?.get?.('retry-after');
   if (!raw) return null;
   const seconds = Number(raw);
   if (Number.isFinite(seconds)) return seconds * 1000;
   const date = Date.parse(raw);
   return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

async function normalizeUploadInput(input, options) {
   let data;
   let name = options.name;
   let mimeType = options.mimeType;

   if (typeof input === 'string') {
      data = await readFile(input);
      name ??= path.basename(input);
   } else if (input && typeof input === 'object' && (input.data || input.path)) {
      name ??= input.name;
      mimeType ??= input.mimeType;
      if (input.path) {
         data = await readFile(input.path);
         name ??= path.basename(input.path);
      } else {
         data = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data);
      }
   } else {
      data = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
   }

   if (!data || data.length === 0) {
      throw new ChatGptWebError('File unggahan kosong', { code: 'CHATGPT_WEB_BAD_INPUT' });
   }
   name ??= 'lampiran.bin';
   mimeType ??= mimeTypeForName(name);
   return { data, name, mimeType };
}

/* --------------------------------------------------------------- exports */

export function createWebSession(options = {}) {
   return new ChatGptWebSession(options);
}

export async function chatgptWeb(prompt, options = {}) {
   const session = options.session instanceof ChatGptWebSession ? options.session : await openSession(options);
   return session.chat(prompt, options);
}

export async function* streamChatWeb(prompt, options = {}) {
   const session = options.session instanceof ChatGptWebSession ? options.session : await openSession(options);
   yield* session.stream(prompt, options);
}

async function openSession(options) {
   if (options.cookieFile) return ChatGptWebSession.load(options);
   const session = createWebSession(options);
   if (!options.cookies && !options.accessToken) {
      throw new ChatGptWebError('Sertakan cookieFile/cookies atau accessToken untuk sesi web', {
         code: 'CHATGPT_WEB_COOKIE_MISSING',
      });
   }
   return session;
}

export default chatgptWeb;
