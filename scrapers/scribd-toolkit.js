/**
 * Scribd public metadata/search/preview toolkit — standalone ESM.
 *
 * Scraper ini hanya memakai jalur publik:
 *   - halaman pencarian Scribd
 *   - halaman dokumen Scribd
 *   - preview yang memang dikirim ke pembaca anonim
 *
 * Scribd dapat memasang CAPTCHA pada request langsung, jadi toolkit memakai
 * Jina Reader sebagai fallback pembaca publik. Toolkit tidak menyelesaikan
 * CAPTCHA, tidak melewati login/paywall, dan tidak memakai endpoint privat
 * aplikasi Android untuk mengambil dokumen berbayar.
 *
 * Unduhan penuh hanya didukung bila pemanggil sudah memiliki URL unduhan
 * langsung yang sah (mis. tautan ekspor milik akun sendiri). Untuk dokumen
 * berbayar, Scribd tetap meminta login/langganan.
 */
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const DEFAULT_READER_ORIGIN = 'https://r.jina.ai/http://';
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_MAX_PREVIEW_CHARS = 50_000;
const MAX_PREVIEW_CHARS = 250_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';

export class ScribdError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number|null, cause?: unknown, details?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'ScribdError';
    this.code = options.code ?? 'SCRIBD_ERROR';
    this.status = options.status ?? null;
    this.details = options.details ?? null;
  }

  toJSON() {
    return { name: this.name, code: this.code, status: this.status, message: this.message };
  }
}

function badInput(message, details = null) {
  return new ScribdError(message, { code: 'SCRIBD_BAD_INPUT', status: 400, details });
}

function positiveInteger(value, fallback, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (value == null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new TypeError(`${name} harus bilangan bulat positif`);
  return Math.min(number, maximum);
}

function timeoutSignal(parentSignal, timeoutMs, label) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new ScribdError(`Timeout ${timeoutMs}ms saat ${label}`, { code: 'SCRIBD_TIMEOUT' }));
  }, timeoutMs);

  const abortFromParent = () => {
    controller.abort(parentSignal?.reason instanceof Error ? parentSignal.reason : new ScribdError('Dibatalkan', { code: 'SCRIBD_ABORTED' }));
  };

  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener?.('abort', abortFromParent, { once: true });

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener?.('abort', abortFromParent);
    },
  };
}

function normalizeQuery(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badInput('Kata kunci pencarian Scribd wajib diisi');
  }
  const query = value.trim().replace(/\s+/g, ' ');
  if (query.length > 160) throw badInput('Kata kunci terlalu panjang (maksimal 160 karakter)');
  return query;
}

function isScribdHost(hostname) {
  const host = hostname.toLowerCase();
  return host === 'scribd.com' || host.endsWith('.scribd.com');
}

/**
 * Normalisasi URL dokumen Scribd.
 * @param {string} input
 */
export function parseScribdDocumentUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw badInput('URL dokumen Scribd wajib diisi');

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw badInput('URL dokumen tidak valid', { input: raw });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badInput('URL dokumen harus memakai HTTP atau HTTPS');
  }
  if (!isScribdHost(parsed.hostname)) {
    throw badInput('URL harus mengarah ke scribd.com', { hostname: parsed.hostname });
  }

  const match = parsed.pathname.match(/^\/(?:document|doc)\/(\d+)(?:\/(.*))?$/i);
  if (!match) throw badInput('URL bukan halaman dokumen Scribd yang didukung');

  const id = match[1];
  const slug = (match[2] || '').replace(/^\/+|\/+$/g, '');
  const canonical = new URL(`https://www.scribd.com/document/${id}${slug ? `/${slug}` : ''}`);
  canonical.search = parsed.search;
  canonical.hash = '';

  return {
    id,
    slug,
    url: canonical.href,
    source_url: parsed.href,
    host: parsed.hostname,
  };
}

function buildSearchUrl(query, page = 1) {
  const url = new URL('https://www.scribd.com/search');
  url.searchParams.set('query', normalizeQuery(query));
  url.searchParams.set('content_type', 'documents');
  if (page > 1) url.searchParams.set('page', String(page));
  return url;
}

function buildReaderUrl(target, readerOrigin = DEFAULT_READER_ORIGIN) {
  const absolute = target instanceof URL ? target : new URL(String(target));
  if (!/^https?:$/.test(absolute.protocol)) throw new TypeError('Target reader harus HTTP/HTTPS');
  if (!readerOrigin.endsWith('/')) throw new TypeError('readerOrigin harus diakhiri "/"');
  return `${readerOrigin}${absolute.href.replace(/^https?:\/\//i, '')}`;
}

function readerHeaders(options = {}) {
  const apiKey = options.apiKey ?? process.env.JINA_API_KEY;
  return {
    accept: 'text/plain,text/markdown;q=0.9,*/*;q=0.5',
    'user-agent': options.userAgent ?? DEFAULT_USER_AGENT,
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    ...(options.headers ?? {}),
  };
}

async function fetchReader(target, options = {}) {
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
  const url = buildReaderUrl(target, options.readerOrigin ?? DEFAULT_READER_ORIGIN);
  const lease = timeoutSignal(options.signal, timeoutMs, 'mengambil halaman publik Scribd');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch tidak tersedia di runtime ini');

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: readerHeaders(options),
      redirect: 'follow',
      signal: lease.signal,
    });

    if (!response.ok) {
      const status = response.status;
      const body = await response.text().catch(() => '');
      const message = /captcha|challenge/i.test(body)
        ? 'Scribd menampilkan CAPTCHA; scraper tidak mencoba melewatinya'
        : `Pembaca publik mengembalikan HTTP ${status}`;
      throw new ScribdError(message, {
        code: status === 401 || status === 403 ? 'SCRIBD_CHALLENGE' : 'SCRIBD_HTTP_ERROR',
        status,
        details: body.slice(0, 500) || null,
      });
    }

    const text = await response.text();
    if (/<title>\s*Client Challenge\s*<\/title>/i.test(text)) {
      throw new ScribdError('Scribd menampilkan CAPTCHA; scraper tidak mencoba melewatinya', {
        code: 'SCRIBD_CHALLENGE',
        status: 429,
      });
    }
    if (!text.trim()) throw new ScribdError('Pembaca publik mengembalikan respons kosong', { code: 'SCRIBD_EMPTY' });

    return { url, finalUrl: response.url || url, status: response.status, body: text };
  } catch (error) {
    if (lease.timedOut()) {
      throw new ScribdError(`Timeout ${timeoutMs}ms saat mengambil halaman publik Scribd`, {
        code: 'SCRIBD_TIMEOUT',
        cause: error,
      });
    }
    throw error;
  } finally {
    lease.cleanup();
  }
}

/**
 * Pisahkan envelope Jina Reader menjadi header dan markdown.
 * @param {string} body
 */
export function parseReaderDocument(body) {
  if (typeof body !== 'string' || body.trim().length === 0) {
    throw new ScribdError('Isi pembaca publik kosong', { code: 'SCRIBD_EMPTY' });
  }

  const marker = body.indexOf('Markdown Content:');
  const headerText = marker >= 0 ? body.slice(0, marker) : body;
  const markdown = marker >= 0 ? body.slice(marker + 'Markdown Content:'.length) : body;
  const header = (name) => {
    const match = headerText.match(new RegExp(`^${name}:\\s*(.*)$`, 'mi'));
    return match ? match[1].trim() : null;
  };

  return {
    title: header('Title'),
    sourceUrl: header('URL Source'),
    finalUrl: header('Final URL'),
    markdown: markdown.replace(/^\s*\n/, ''),
  };
}

function cleanText(value) {
  return String(value ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseCompactNumber(value) {
  if (!value) return null;
  const match = String(value).trim().replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*([KMB])?$/i);
  if (!match) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number)) return null;
  const multiplier = { K: 1_000, M: 1_000_000, B: 1_000_000_000 }[match[2]?.toUpperCase()] ?? 1;
  return Math.round(number * multiplier);
}

/**
 * Parse hasil pencarian dari markdown Jina Reader.
 * @param {string} markdown
 * @param {{ limit?: number }} [options]
 */
export function parseScribdSearch(markdown, options = {}) {
  if (typeof markdown !== 'string' || markdown.trim().length === 0) return [];
  const limit = positiveInteger(options.limit, DEFAULT_SEARCH_LIMIT, 'limit', MAX_SEARCH_LIMIT);
  const resultPattern = /^\*\s+\[([^\]]+)\]\((https?:\/\/(?:[^/\s]+\.)?scribd\.com\/(?:document|doc)\/\d+\/[^)\s]+)\)/gmi;
  const matches = [...markdown.matchAll(resultPattern)];
  const results = [];
  const seen = new Set();

  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const title = cleanText(match[1]);
    let parsedUrl;
    try {
      parsedUrl = parseScribdDocumentUrl(match[2]);
    } catch {
      continue;
    }
    if (seen.has(parsedUrl.id)) continue;
    seen.add(parsedUrl.id);

    const start = match.index ?? 0;
    const end = matches[index + 1]?.index ?? markdown.length;
    const block = markdown.slice(start, end);
    const views = block.match(/([\d.,]+\s*[KMB]?)\s+views/i)?.[1] ?? null;
    const pages = block.match(/([\d,]+)\s+pages/i)?.[1] ?? null;
    const thumbnail = block.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i)?.[1] ?? null;
    const description = block.match(/\nDescription\s*\n+([\s\S]*?)(?=\n\*   \[|\n###\s|\n##\s|$)/i)?.[1] ?? null;

    results.push({
      id: parsedUrl.id,
      title: title || null,
      url: parsedUrl.url,
      thumbnail_url: thumbnail,
      views: parseCompactNumber(views),
      pages: parseCompactNumber(pages),
      description: cleanText(description) || null,
    });

    if (results.length >= limit) break;
  }

  return results;
}

function findDirectDownloadUrl(markdown) {
  const links = [...markdown.matchAll(/\[([^\]]*download[^\]]*)\]\((https?:\/\/[^)\s]+)\)/gi)];
  for (const [, label, href] of links) {
    if (/oauth\/signup|signup|login/i.test(href)) continue;
    const isFile = /\.(?:pdf|docx?|pptx?|xlsx?|rtf|epub|txt)(?:\?|$)/i.test(href);
    const isDocumentDownload = /document_downloads/i.test(href) && /\.(?:pdf|docx?|pptx?|xlsx?|rtf|epub|txt)(?:\?|$)/i.test(href);
    if (isFile || isDocumentDownload) {
      return { label: cleanText(label), url: href };
    }
  }
  return null;
}

/**
 * Parse metadata dan preview dari markdown halaman dokumen.
 * @param {string} markdown
 * @param {{ sourceUrl?: string, maxPreviewChars?: number }} [options]
 */
export function parseScribdDocument(markdown, options = {}) {
  if (typeof markdown !== 'string' || markdown.trim().length === 0) {
    throw new ScribdError('Markdown dokumen kosong', { code: 'SCRIBD_EMPTY' });
  }

  const title = cleanText(markdown.match(/^#\s+(.+)$/m)?.[1]) || null;
  const stats = markdown.match(/([\d.,]+\s*[KMB]?)\s+views\s+([\d,]+)\s+pages/i);
  const ratings = markdown.match(/([\d.]+)\s+ratings?\b/i)?.[1] ?? null;
  const useful = markdown.match(/(\d+)%\s+found this document useful/i)?.[1] ?? null;
  const uploader = markdown.match(/##\s+Uploaded by\s*\n+\s*\[([^\]]+)\]\((https?:\/\/[^)]+)\)/i);
  const download = findDirectDownloadUrl(markdown);

  const previewMatch = markdown.match(/You are on page\s+(\d+)[\s\S]*?\n(?:\d+\s*\n+)?([\s\S]*?)(?=\nRecommended\b|\n\[Download to read ad-free\]|$)/i);
  const maxPreviewChars = positiveInteger(options.maxPreviewChars, DEFAULT_MAX_PREVIEW_CHARS, 'maxPreviewChars', MAX_PREVIEW_CHARS);
  let previewText = cleanText(previewMatch?.[2]);
  if (previewText && stats?.[2]) {
    const pageCount = String(stats[2]).replace(/,/g, '');
    if (previewText.startsWith(`${pageCount}\n`)) previewText = previewText.slice(pageCount.length).trimStart();
  }
  const preview = previewText
    ? previewText.slice(0, maxPreviewChars)
    : null;

  const url = options.sourceUrl ? parseScribdDocumentUrl(options.sourceUrl) : null;

  return {
    id: url?.id ?? null,
    title,
    url: url?.url ?? null,
    uploader: uploader
      ? {
          name: cleanText(uploader[1]),
          url: uploader[2],
        }
      : null,
    views: parseCompactNumber(stats?.[1]),
    pages: parseCompactNumber(stats?.[2]),
    ratings: ratings == null ? null : Number(ratings),
    useful_percent: useful == null ? null : Number(useful),
    preview: preview
      ? {
          page: Number(previewMatch?.[1] ?? 1),
          text: preview,
          chars: preview.length,
          truncated: previewText.length > preview.length,
        }
      : null,
    download: {
      available: Boolean(download),
      url: download?.url ?? null,
      requires_login: !download,
      reason: download
        ? null
        : 'Scribd hanya menawarkan unduhan penuh lewat akun/langganan; scraper tidak melewati autentikasi.',
    },
  };
}

/**
 * Cari dokumen publik di Scribd.
 * @param {string} query
 * @param {object} [options]
 */
export async function searchScribd(query, options = {}) {
  const normalizedQuery = normalizeQuery(query);
  const limit = positiveInteger(options.limit, DEFAULT_SEARCH_LIMIT, 'limit', MAX_SEARCH_LIMIT);
  const page = positiveInteger(options.page, 1, 'page');
  const searchUrl = buildSearchUrl(normalizedQuery, page);
  const response = await fetchReader(searchUrl, options);
  const parsed = parseReaderDocument(response.body);
  const results = parseScribdSearch(parsed.markdown, { limit });
  const total = parseCompactNumber(parsed.markdown.match(/([\d,]+)\s+results/i)?.[1]);

  return {
    status: 200,
    success: true,
    message: `Pencarian publik Scribd selesai (${results.length} hasil)`,
    source: 'scribd-public',
    result: {
      query: normalizedQuery,
      page,
      total,
      returned: results.length,
      provider: 'r.jina.ai',
      results,
    },
  };
}

/**
 * Ambil metadata dan preview publik sebuah dokumen Scribd.
 * @param {string} documentUrl
 * @param {object} [options]
 */
export async function readScribdDocument(documentUrl, options = {}) {
  const document = parseScribdDocumentUrl(documentUrl);
  const response = await fetchReader(document.url, options);
  const parsed = parseReaderDocument(response.body);
  const result = parseScribdDocument(parsed.markdown, {
    sourceUrl: document.url,
    maxPreviewChars: options.maxPreviewChars,
  });
  if (!result.title) result.title = parsed.title;

  return {
    status: 200,
    success: true,
    message: 'Metadata dan preview publik Scribd berhasil dibaca',
    source: 'scribd-public',
    result: {
      ...result,
      provider: 'r.jina.ai',
    },
  };
}

function assertDownloadUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw badInput('downloadUrl tidak valid');
  }
  if (url.protocol !== 'https:') throw badInput('downloadUrl harus HTTPS');
  if (/oauth\/signup|\/signup|\/login/i.test(url.pathname)) {
    throw new ScribdError('URL tersebut adalah halaman login/signup, bukan berkas unduhan', {
      code: 'SCRIBD_AUTH_REQUIRED',
      status: 401,
    });
  }
  return url.href;
}

function canSendScribdCookie(downloadUrl) {
  try {
    const host = new URL(downloadUrl).hostname.toLowerCase();
    return host === 'scribd.com' || host.endsWith('.scribd.com') || host === 'scribdassets.com' || host.endsWith('.scribdassets.com');
  } catch {
    return false;
  }
}

function downloadHeaders(options = {}, downloadUrl = '') {
  const cookie = options.cookie && canSendScribdCookie(downloadUrl) ? options.cookie : undefined;
  return {
    accept:
      'application/pdf,application/msword,' +
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document,' +
      'application/octet-stream;q=0.9,*/*;q=0.5',
    'user-agent': options.userAgent ?? DEFAULT_USER_AGENT,
    ...(options.referer ? { referer: options.referer } : {}),
    ...(cookie ? { cookie } : {}),
    ...(options.headers ?? {}),
  };
}

async function downloadToFile(downloadUrl, outputPath, options = {}) {
  const maxBytes = positiveInteger(options.maxBytes ?? options.maxDownloadBytes, DEFAULT_MAX_DOWNLOAD_BYTES, 'maxBytes');
  const timeoutMs = positiveInteger(options.timeoutMs, 120_000, 'timeoutMs');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch tidak tersedia di runtime ini');

  const lease = timeoutSignal(options.signal, timeoutMs, 'mengunduh berkas');
  try {
    const response = await fetchImpl(downloadUrl, {
      method: 'GET',
      headers: downloadHeaders(options, downloadUrl),
      redirect: 'follow',
      signal: lease.signal,
    });
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (!response.ok || !response.body || /text\/html|application\/json/i.test(contentType)) {
      await response.body?.cancel?.();
      throw new ScribdError(
        `URL unduhan mengembalikan HTTP ${response.status} (${contentType || 'tanpa content-type'})`,
        { code: 'SCRIBD_BAD_DOWNLOAD', status: response.status },
      );
    }

    await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
    const file = await open(outputPath, 'wx').catch((error) => {
      if (error.code === 'EEXIST') {
        throw new ScribdError(`Berkas ${outputPath} sudah ada`, { code: 'SCRIBD_FILE_EXISTS', cause: error });
      }
      throw error;
    });

    let bytes = 0;
    try {
      await pipeline(
        Readable.fromWeb(response.body),
        new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > maxBytes) {
              callback(new ScribdError(`Unduhan melebihi batas ${maxBytes} byte`, { code: 'SCRIBD_TOO_LARGE' }));
              return;
            }
            callback(null, chunk);
          },
        }),
        file.createWriteStream(),
        { signal: lease.signal },
      );
    } catch (error) {
      await file.close().catch(() => {});
      await rm(outputPath, { force: true });
      throw error;
    }

    return { path: outputPath, bytes, content_type: contentType };
  } catch (error) {
    if (lease.timedOut()) {
      throw new ScribdError(`Timeout ${timeoutMs}ms saat mengunduh berkas`, { code: 'SCRIBD_TIMEOUT', cause: error });
    }
    throw error;
  } finally {
    lease.cleanup();
  }
}

/**
 * Unduh dokumen hanya bila URL berkas langsung sudah tersedia secara sah.
 *
 * Untuk dokumen yang tidak punya tautan publik langsung, fungsi ini sengaja
 * berhenti dengan SCRIBD_AUTH_REQUIRED. Ini mencegah scraper menjadi alat
 * bypass login/paywall.
 *
 * @param {string} documentUrl
 * @param {string} outputPath
 * @param {object} [options]
 */
export async function downloadScribdDocument(documentUrl, outputPath, options = {}) {
  const document = parseScribdDocumentUrl(documentUrl);
  if (typeof outputPath !== 'string' || outputPath.trim().length === 0) {
    throw badInput('outputPath wajib diisi untuk mengunduh dokumen');
  }

  let downloadUrl = options.downloadUrl;
  let metadata = null;
  if (!downloadUrl) {
    const preview = await readScribdDocument(document.url, options);
    metadata = preview.result;
    downloadUrl = preview.result.download?.url;
  }

  if (!downloadUrl) {
    throw new ScribdError(
      'Dokumen ini tidak menyediakan URL unduhan publik. Login/langganan Scribd diperlukan; ' +
        'scraper tidak melewati autentikasi. Jika Anda punya tautan ekspor yang sah, kirim lewat options.downloadUrl.',
      {
        code: 'SCRIBD_AUTH_REQUIRED',
        status: 401,
        details: { document_id: document.id, title: metadata?.title ?? null },
      },
    );
  }

  const safeUrl = assertDownloadUrl(downloadUrl);
  const file = await downloadToFile(safeUrl, outputPath, {
    ...options,
    referer: options.referer ?? document.url,
  });

  return {
    status: 200,
    success: true,
    message: 'Dokumen berhasil diunduh dari URL yang diberikan',
    source: 'scribd-public',
    result: {
      id: document.id,
      title: metadata?.title ?? null,
      url: document.url,
      download_url: safeUrl,
      file,
    },
  };
}

/**
 * Entry point seragam untuk penggunaan standalone.
 *
 *   await scribdToolkit('nodejs', { mode: 'search' });
 *   await scribdToolkit('https://www.scribd.com/document/123/Judul');
 *   await scribdToolkit('https://www.scribd.com/document/123/Judul', {
 *     outputPath: 'out/dokumen.pdf',
 *     downloadUrl: '<url-berkas-langsung-yang-sah>',
 *   });
 *
 * @param {string} input URL dokumen atau kata kunci
 * @param {object} [options]
 */
export async function scribdToolkit(input, options = {}) {
  const value = input ?? options.query ?? options.input;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badInput('Masukkan URL dokumen atau kata kunci Scribd');
  }

  const mode = options.mode ?? options.action;
  if (mode && !['search', 'read', 'metadata', 'download'].includes(mode)) {
    throw badInput('mode harus search, read, metadata, atau download');
  }

  let document = null;
  try {
    document = parseScribdDocumentUrl(value);
  } catch {
    document = null;
  }

  if (mode === 'search' || options.search === true || (!mode && !document)) {
    return searchScribd(value, options);
  }

  if (!document) throw badInput('URL dokumen Scribd tidak valid');

  const outputPath = options.outputPath ?? options.downloadPath;
  if (mode === 'download' || outputPath) {
    if (!outputPath) throw badInput('Mode download membutuhkan outputPath');
    return downloadScribdDocument(document.url, outputPath, options);
  }

  return readScribdDocument(document.url, options);
}

export { scribdToolkit as scribd };
export default scribdToolkit;
