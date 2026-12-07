/**
 * GPTMail (mail.chatgpt.org.uk) temporary email toolkit — standalone, ESM, tanpa Chromium.
 *
 * Struktur situs hasil inspeksi DevTools Network:
 *
 *   GET  /api/domains/public?view=bootstrap      katalog domain + subdomain + MX target
 *   GET  /api/domains/subdomains?domain=...      detail subdomain satu domain
 *   POST /api/browser-verification               cookie `gm_browser_verified` (wajib untuk sesi web)
 *   POST /api/inbox-token                        { email, include_emails } -> auth.token
 *   GET  /api/emails?email=...                   daftar email (header `x-inbox-token`)
 *   GET  /api/emails/changes?email=...&since=... polling perubahan
 *   GET  /api/emails/stream?email=...&since=...  SSE `connected` / `new_email` / `stream_complete`
 *   GET  /api/email/{id}?email=...&include_raw=  detail email
 *   DELETE /api/email/{id}?email=...             hapus satu email
 *   DELETE /api/emails/clear?email=...           kosongkan inbox (loop selama `has_more`)
 *   POST /api/private-domains/unlock             { email, password } -> auth.token
 *   GET  /api/generate-identity                  identitas acak untuk form
 *   GET  /api/stats                              statistik situs
 *   GET  /api/public-key-status?reveal=1         kunci API publik (header `X-Public-Key-Reveal: click`)
 *
 * Jalur API key (resmi, lihat /api):
 *   GET|POST /api/generate-email                 { prefix, domain } -> data.email
 *   GET  /api/emails?email=...                   header `x-api-key`
 *
 * Pemakaian:
 *
 *   const inbox = await createGptMailInbox({ name: 'demo', domain: 'swiftotter.cyou' });
 *   console.log(inbox.result.email);
 *
 *   for await (const event of streamGptMailInbox({ email: inbox.result.email, durationMs: 60_000 })) {
 *     if (event.type === 'new_email') console.log(event.email.subject);
 *   }
 */
import { randomBytes } from 'node:crypto';

const DEFAULT_BASE_URL = 'https://mail.chatgpt.org.uk';
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_IDLE_MS = 90_000;
const DEFAULT_RETRIES = 1;
const STREAM_RECONNECT_DELAYS = [5_000, 15_000, 30_000, 60_000];
const LOCAL_PART_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export class GptMailError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number|null, cause?: unknown, details?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'GptMailError';
    this.code = options.code ?? 'GPTMAIL_ERROR';
    this.status = options.status ?? null;
    this.details = options.details ?? null;
    this.retryAfterMs = null;
  }

  toJSON() {
    return { name: this.name, code: this.code, status: this.status, message: this.message };
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new GptMailError('Dibatalkan', { code: 'GPTMAIL_ABORTED' }));
      return;
    }
    let timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new GptMailError('Dibatalkan', { code: 'GPTMAIL_ABORTED' }));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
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
  return url.origin;
}

export function normalizeEmailAddress(value) {
  const email = String(value ?? '').trim().toLowerCase();
  const at = email.indexOf('@');
  if (at <= 0 || at === email.length - 1 || email.indexOf('@', at + 1) !== -1) {
    throw new GptMailError('Alamat email tidak valid', { code: 'GPTMAIL_BAD_INPUT', status: 400 });
  }
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!LOCAL_PART_PATTERN.test(local)) {
    throw new GptMailError('Nama email hanya boleh huruf, angka, titik, garis bawah, atau strip (maks 64)', {
      code: 'GPTMAIL_BAD_INPUT',
      status: 400,
    });
  }
  if (!DOMAIN_PATTERN.test(domain)) {
    throw new GptMailError(`Domain email tidak valid: ${domain}`, { code: 'GPTMAIL_BAD_INPUT', status: 400 });
  }
  return `${local}@${domain}`;
}

export function randomLocalPart() {
  return `temp${randomBytes(4).toString('hex')}`;
}

function hostFromEmail(email) {
  const at = email.indexOf('@');
  return at < 0 ? '' : email.slice(at + 1);
}

function localFromEmail(email) {
  const at = email.indexOf('@');
  return at < 0 ? email : email.slice(0, at);
}

function setCookiesFromResponse(response) {
  if (typeof response.headers?.getSetCookie === 'function') return response.headers.getSetCookie();
  const value = response.headers?.get?.('set-cookie');
  if (!value) return [];
  return value.split(/,(?=\s*[^;,=\s]+=)/g).map((item) => item.trim());
}

class CookieJar {
  constructor() {
    this.values = new Map();
  }

  capture(response) {
    for (const raw of setCookiesFromResponse(response)) {
      const segments = raw.split(';');
      const pair = segments.shift()?.trim() ?? '';
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      const maxAge = Number(
        segments
          .map((segment) => segment.trim().split('='))
          .find(([key]) => String(key).toLowerCase() === 'max-age')?.[1],
      );
      if (Number.isFinite(maxAge) && maxAge <= 0) this.values.delete(name);
      else this.values.set(name, value);
    }
  }

  header() {
    return [...this.values].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  toObject() {
    return Object.fromEntries(this.values);
  }
}

function errorMessageFromText(text, fallback) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return fallback;
  try {
    const data = JSON.parse(trimmed);
    if (typeof data?.error === 'string') return data.error;
    if (typeof data?.message === 'string') return data.message;
    if (typeof data?.detail === 'string') return data.detail;
    return fallback;
  } catch {
    if (/<html/i.test(trimmed)) return `${fallback} (respons HTML, kemungkinan Cloudflare/challenge)`;
    return trimmed.slice(0, 300);
  }
}

function errorForResponse(response, text) {
  const code = response.status === 428
    ? 'GPTMAIL_BROWSER_VERIFICATION_REQUIRED'
    : response.status === 429
      ? 'GPTMAIL_RATE_LIMITED'
      : response.status === 401 || response.status === 403
        ? 'GPTMAIL_FORBIDDEN'
        : 'GPTMAIL_HTTP_ERROR';
  const error = new GptMailError(errorMessageFromText(text, `GPTMail mengembalikan HTTP ${response.status}`), {
    code,
    status: response.status,
    details: { body: String(text || '').slice(0, 1000) },
  });
  const retryAfter = response.headers?.get?.('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    error.retryAfterMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(retryAfter) - Date.now()) || null;
  }
  return error;
}

function isMailboxAccessDenied(error) {
  return error?.status === 403 && /mailbox access denied/i.test(String(error?.message || ''));
}

function isRetryable(error) {
  if (!error || error.code === 'GPTMAIL_ABORTED') return false;
  if (error.status == null) return error.code === 'GPTMAIL_NETWORK_ERROR' || error.code === 'GPTMAIL_TIMEOUT';
  return error.status === 429 || error.status >= 500;
}

function normalizeFetchError(error, label) {
  if (error instanceof GptMailError) return error;
  if (error?.name === 'AbortError') {
    return new GptMailError(`Permintaan dibatalkan/di-timeout: ${label}`, { code: 'GPTMAIL_TIMEOUT', cause: error });
  }
  return new GptMailError(`Gagal menghubungi GPTMail: ${error?.message ?? error}`, {
    code: 'GPTMAIL_NETWORK_ERROR',
    cause: error,
  });
}

function makeLease(parentSignal, timeoutMs, label) {
  const controller = new AbortController();
  let timer = null;
  const abortFromParent = () => controller.abort(parentSignal.reason);

  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener?.('abort', abortFromParent, { once: true });

  const arm = (ms) => {
    if (timer) clearTimeout(timer);
    if (!(ms > 0)) return;
    timer = setTimeout(() => controller.abort(new GptMailError(`Timeout ${ms}ms: ${label}`, { code: 'GPTMAIL_TIMEOUT' })), ms);
  };
  arm(timeoutMs);

  return {
    signal: controller.signal,
    tough: () => arm(timeoutMs),
    cleanup() {
      if (timer) clearTimeout(timer);
      parentSignal?.removeEventListener?.('abort', abortFromParent);
    },
  };
}

function parseSseBlock(block) {
  const data = [];
  let event = 'message';
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (!data.length) return null;
  const raw = data.join('\n').trim();
  if (!raw) return null;
  try {
    return { event, data: JSON.parse(raw) };
  } catch {
    return { event, data: { type: event, raw } };
  }
}

/**
 * Ambil kode verifikasi (OTP/link token) dari subjek + isi email.
 * @param {unknown} text
 * @returns {string|null}
 */
export function findVerificationCode(text) {
  const source = String(text ?? '');
  if (!source) return null;
  const digits = source.match(/(?<!\d)(\d{4,8})(?!\d)/);
  if (digits) return digits[1];
  const token = source.match(/(?<![A-Za-z0-9])([A-Z0-9]{5,8})(?![A-Za-z0-9])/);
  return token ? token[1] : null;
}

/**
 * @param {Record<string, any>} data payload detail dari /api/email/{id}
 */
export function normalizeEmailDetail(data = {}) {
  const attachments = Array.isArray(data.attachments)
    ? data.attachments.map((item) => ({
        id: item?.id ?? null,
        filename: item?.filename ?? item?.name ?? null,
        content_type: item?.content_type ?? item?.mime_type ?? null,
        size: item?.size ?? null,
        download_url: item?.download_url ?? item?.url ?? null,
      }))
    : [];
  const text = data.text_content ?? data.text ?? data.content ?? data.body_text ?? data.plain_text ?? '';
  const html = data.html_content ?? data.html ?? data.body_html ?? '';
  const plainForCode = text || String(html).replace(/<[^>]+>/g, ' ');
  return {
    id: data.id ?? null,
    subject: data.subject ?? '(tanpa subjek)',
    from_address: data.from_address ?? data.from ?? null,
    from_name: data.from_name ?? null,
    to_address: data.to_address ?? null,
    timestamp: data.timestamp ?? data.created_at ?? null,
    text,
    html,
    has_html: Boolean(data.has_html) || Boolean(html),
    headers: data.headers ?? null,
    raw_size: data.raw_size ?? null,
    attachments,
    attachment_count: attachments.length || Number(data.attachment_count || 0),
    verification_code: findVerificationCode(`${data.subject ?? ''}\n${plainForCode}`),
    raw: data,
  };
}

export class GptMailSession {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') throw new TypeError('fetch tidak tersedia di runtime ini');
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.locale = options.locale ?? 'en-US,en;q=0.9';
    this.timeoutMs = positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.streamIdleMs = positiveNumber(options.streamIdleMs, DEFAULT_STREAM_IDLE_MS, 'streamIdleMs');
    this.retries = nonnegativeInteger(options.retries, DEFAULT_RETRIES, 'retries');
    this.retryDelayMs = positiveNumber(options.retryDelayMs, 800, 'retryDelayMs');
    this.apiKey = options.apiKey ?? null;
    this.cookies = new CookieJar();
    this.verifiedUntil = null;
    this.email = options.email ? normalizeEmailAddress(options.email) : null;
    this.token = options.token ?? null;
    this.tokenExpiresAt = options.tokenExpiresAt ?? null;
  }

  _headers(extra = {}) {
    const cookie = this.cookies.header();
    return {
      'user-agent': this.userAgent,
      accept: 'application/json, text/plain, */*',
      'accept-language': this.locale,
      origin: this.baseUrl,
      referer: `${this.baseUrl}/`,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      ...(cookie ? { cookie } : {}),
      ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
      ...extra,
    };
  }

  /**
   * @param {string} path
   * @param {object} [options]
   */
  async request(path, options = {}) {
    const {
      method = 'GET',
      body,
      headers = {},
      accept = 'application/json',
      signal,
      timeoutMs = this.timeoutMs,
      retries = this.retries,
    } = options;

    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl) {
      throw new GptMailError(`Endpoint menunjuk host lain: ${url.origin}`, { code: 'GPTMAIL_BAD_URL' });
    }

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const lease = makeLease(signal, timeoutMs, `${method} ${url.pathname}`);
      try {
        const response = await this.fetchImpl(url, {
          method,
          headers: this._headers({
            accept,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...headers,
          }),
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'follow',
          signal: lease.signal,
          cache: 'no-store',
        });
        this.cookies.capture(response);
        const text = await response.text();
        if (!response.ok) throw errorForResponse(response, text);
        if (!text) return { data: null, status: response.status, headers: response.headers };

        let data;
        try {
          data = JSON.parse(text);
        } catch (error) {
          throw new GptMailError(`Respons JSON tidak valid dari ${url.pathname}`, {
            code: 'GPTMAIL_BAD_JSON',
            status: response.status,
            cause: error,
            details: { body: text.slice(0, 500) },
          });
        }
        return { data, status: response.status, headers: response.headers };
      } catch (error) {
        lastError = normalizeFetchError(error, `${method} ${url.pathname}`);
        if (attempt >= retries || !isRetryable(lastError)) throw lastError;
        await sleep(lastError.retryAfterMs ?? this.retryDelayMs * (attempt + 1), signal);
      } finally {
        lease.cleanup();
      }
    }
    throw lastError;
  }

  /**
   * Verifikasi browser (cookie `gm_browser_verified`) yang dibutuhkan endpoint sesi web.
   * @param {object} [options]
   */
  async ensureVerified(options = {}) {
    if (this.verifiedUntil && this.verifiedUntil > Date.now() / 1000) return { expires_at: this.verifiedUntil };
    const { data } = await this.request('/api/browser-verification', { method: 'POST', body: {}, ...options });
    const expires = Number(data?.data?.expires_at || 0);
    if (!data?.success || !expires) {
      throw new GptMailError('Verifikasi browser GPTMail gagal', {
        code: 'GPTMAIL_VERIFICATION_FAILED',
        status: 428,
        details: data,
      });
    }
    this.verifiedUntil = expires;
    return { expires_at: expires };
  }

  /** @param {{ bootstrap?: boolean, domain?: string }} [options] */
  async listDomains(options = {}) {
    const params = new URLSearchParams();
    if (options.bootstrap) params.set('view', 'bootstrap');
    if (options.domain) params.set('domain', String(options.domain).trim().toLowerCase());
    const query = params.size ? `?${params}` : '';
    const { data } = await this.request(`/api/domains/public${query}`);
    if (!data?.success) {
      throw new GptMailError(data?.error || 'Katalog domain tidak bisa dibaca', { code: 'GPTMAIL_DOMAINS_FAILED', details: data });
    }
    const payload = data.data ?? {};
    return {
      mx_target: payload.mx_target ?? null,
      complete: Boolean(payload.complete),
      domains: (payload.domains ?? []).map((item) => ({
        id: item.id ?? null,
        domain: item.domain_name ?? item.domain,
        is_active: Boolean(Number(item.is_active ?? 1)),
        visibility: item.visibility ?? 'public',
      })),
      subdomains: (payload.subdomains ?? []).map((item) => ({
        domain: item.domain,
        wildcard: Boolean(item.wildcard),
        children: Array.isArray(item.children) ? item.children : [],
        exclusions: Array.isArray(item.exclusions) ? item.exclusions : [],
      })),
    };
  }

  /** @param {string} domain @param {string} [selected] */
  async getSubdomains(domain, selected) {
    const params = new URLSearchParams({ domain: String(domain).trim().toLowerCase() });
    if (selected) params.set('selected', String(selected).trim().toLowerCase());
    const { data } = await this.request(`/api/domains/subdomains?${params}`);
    if (!data?.success) {
      throw new GptMailError(data?.error || `Subdomain ${domain} tidak didukung`, {
        code: 'GPTMAIL_DOMAIN_UNSUPPORTED',
        status: 404,
        details: data,
      });
    }
    const payload = data.data ?? {};
    return {
      domain: payload.domain ?? domain,
      wildcard: Boolean(payload.wildcard),
      children: Array.isArray(payload.children) ? payload.children : [],
      exclusions: Array.isArray(payload.exclusions) ? payload.exclusions : [],
    };
  }

  /** @param {{ reveal?: boolean }} [options] */
  async publicKey(options = {}) {
    const reveal = options.reveal !== false;
    const path = reveal ? '/api/public-key-status?reveal=1' : '/api/public-key-status';
    await this.ensureVerified();
    const { data } = await this.request(path, {
      headers: reveal ? { 'x-public-key-reveal': 'click' } : {},
    });
    if (!data?.success || !data.data) {
      throw new GptMailError(data?.error || 'Kunci API publik tidak tersedia', {
        code: 'GPTMAIL_PUBLIC_KEY_FAILED',
        details: data,
      });
    }
    return {
      key: data.data.key ?? null,
      is_active: Boolean(data.data.is_active),
      daily_limit: data.data.daily_limit ?? null,
      used_today: data.data.used_today ?? null,
      remaining_today: data.data.remaining_today ?? null,
      reset_at: data.data.reset_at ?? null,
    };
  }

  /**
   * Buat alamat baru, lalu (opsional) buka token inbox-nya.
   *
   * @param {object} [options]
   * @param {string} [options.name] prefix lokal, mis. `demo` atau `demo.test`
   * @param {string} [options.domain] domain kustom, mis. `swiftotter.cyou`
   * @param {string} [options.subdomain] label subdomain (dipakai bersama `domain`)
   * @param {string} [options.address] alamat lengkap (menang atas name/domain)
   * @param {boolean} [options.includeEmails]
   * @param {boolean} [options.useApiKey] pakai `/api/generate-email` bila API key tersedia
   */
  async createInbox(options = {}) {
    const includeEmails = options.includeEmails !== false;
    const apiKey = options.apiKey ?? this.apiKey;
    const address = await this.resolveAddress({ ...options, apiKey });
    const opened = await this.openInbox(address, { includeEmails });
    return {
      email: address,
      name: localFromEmail(address),
      domain: hostFromEmail(address),
      inbox: opened.inbox,
      auth: opened.auth,
    };
  }

  /** @param {Record<string, any>} options */
  async resolveAddress(options = {}) {
    if (options.address) return normalizeEmailAddress(options.address);

    const explicitDomain = options.domain ? String(options.domain).trim().toLowerCase() : null;
    const explicitName = options.name ? String(options.name).trim() : null;
    const fullDomain = explicitDomain && options.subdomain
      ? `${String(options.subdomain).trim().toLowerCase()}.${explicitDomain}`
      : explicitDomain;

    const apiKey = options.apiKey ?? this.apiKey;
    if (apiKey && (options.useApiKey !== false)) {
      const body = { ...(explicitName ? { prefix: explicitName } : {}), ...(fullDomain ? { domain: fullDomain } : {}) };
      const method = explicitName || fullDomain ? 'POST' : 'GET';
      const { data } = await this.request('/api/generate-email', {
        method,
        ...(method === 'POST' ? { body } : {}),
        headers: { 'x-api-key': apiKey },
      });
      if (!data?.success || !data.data?.email) {
        throw new GptMailError(data?.error || 'Email tidak bisa dibuat lewat API key', {
          code: 'GPTMAIL_GENERATE_FAILED',
          details: data,
        });
      }
      return normalizeEmailAddress(data.data.email);
    }

    if (fullDomain) {
      const name = explicitName ? explicitName : randomLocalPart();
      return normalizeEmailAddress(`${name}@${fullDomain}`);
    }

    const catalog = await this.listDomains({ bootstrap: true });
    const candidates = catalog.domains.filter((item) => item.is_active);
    if (!candidates.length) {
      throw new GptMailError('Tidak ada domain publik aktif', { code: 'GPTMAIL_NO_DOMAIN' });
    }
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    const name = explicitName ? explicitName : randomLocalPart();
    return normalizeEmailAddress(`${name}@${picked.domain}`);
  }

  /**
   * Minta token inbox untuk alamat tertentu.
   * @param {string} email
   * @param {{ includeEmails?: boolean }} [options]
   */
  async openInbox(email, options = {}) {
    const address = normalizeEmailAddress(email);
    const includeEmails = options.includeEmails !== false;
    await this.ensureVerified();
    const postToken = () =>
      this.request('/api/inbox-token', {
        method: 'POST',
        body: { email: address, ...(includeEmails ? { include_emails: true } : {}) },
      });

    let data;
    try {
      data = (await postToken()).data;
    } catch (error) {
      if (error?.status !== 428) throw error;
      // Cookie verifikasi kadang belum terbaca server; ulangi sekali, lalu
      // paksa verifikasi baru bila server masih menolak.
      try {
        data = (await postToken()).data;
      } catch (retryError) {
        if (retryError?.status !== 428) throw retryError;
        this.verifiedUntil = null;
        await this.ensureVerified();
        data = (await postToken()).data;
      }
    }

    if (!data?.success || !data.auth?.token) {
      throw new GptMailError(data?.error || 'Token inbox tidak bisa dibuat', {
        code: 'GPTMAIL_TOKEN_FAILED',
        status: 403,
        details: data,
      });
    }

    this.email = address;
    this.token = data.auth.token;
    this.tokenExpiresAt = data.auth.expires_at ?? null;

    return {
      email: address,
      auth: { token: data.auth.token, expires_at: data.auth.expires_at ?? null },
      inbox: data.data?.inbox ?? { emails: [], count: 0, cursor: 0, has_more: false, next_cursor: null },
    };
  }

  /** @param {{ email?: string, includeEmails?: boolean }} [options] */
  async renewToken(options = {}) {
    return this.openInbox(options.email ?? this.email, { includeEmails: Boolean(options.includeEmails) });
  }

  /**
   * Panggilan yang membutuhkan `x-inbox-token`, dengan perpanjangan otomatis saat
   * server membalas 403 "Mailbox access denied".
   * @param {string} path
   * @param {object} [options]
   */
  async authed(path, options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    let token = options.token ?? this.token;
    if (!token) token = (await this.openInbox(address, { includeEmails: false })).auth.token;

    try {
      return (await this.request(path, { ...options, headers: { ...options.headers, 'x-inbox-token': token } }));
    } catch (error) {
      if (!isMailboxAccessDenied(error)) throw error;
      token = (await this.renewToken({ email: address })).auth.token;
      return this.request(path, { ...options, headers: { ...options.headers, 'x-inbox-token': token } });
    }
  }

  /**
   * @param {object} [options]
   * @param {string} [options.email]
   * @param {number} [options.limit]
   * @param {number} [options.beforeTimestamp]
   * @param {string} [options.beforeId]
   */
  async listEmails(options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    const params = new URLSearchParams({ email: address });
    if (options.beforeTimestamp) {
      params.set('before_timestamp', String(options.beforeTimestamp));
      if (options.beforeId) params.set('before_id', String(options.beforeId));
    }
    const { data } = await this.authed(`/api/emails?${params}`, { email: address });
    if (!data?.success) {
      throw new GptMailError(data?.error || 'Inbox tidak bisa dibaca', { code: 'GPTMAIL_INBOX_FAILED', details: data });
    }
    const inbox = data.data ?? {};
    const emails = Array.isArray(inbox.emails) ? inbox.emails : [];
    return {
      email: address,
      count: inbox.count ?? emails.length,
      cursor: inbox.cursor ?? null,
      has_more: Boolean(inbox.has_more),
      next_cursor: inbox.next_cursor ?? null,
      emails: options.limit ? emails.slice(0, options.limit) : emails,
    };
  }

  /**
   * @param {object} [options]
   * @param {string} [options.email]
   * @param {number} [options.since]
   */
  async getChanges(options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    const since = Math.max(0, Math.floor(Number(options.since || 0)));
    const { data } = await this.authed(`/api/emails/changes?email=${encodeURIComponent(address)}&since=${since}`, {
      email: address,
    });
    if (!data?.success) {
      throw new GptMailError(data?.error || 'Perubahan inbox tidak bisa dibaca', {
        code: 'GPTMAIL_CHANGES_FAILED',
        details: data,
      });
    }
    const payload = data.data ?? {};
    return {
      email: address,
      cursor: payload.cursor ?? since,
      has_more: Boolean(payload.has_more),
      emails: Array.isArray(payload.emails) ? payload.emails : [],
    };
  }

  /**
   * @param {string} id
   * @param {{ email?: string, includeRaw?: boolean }} [options]
   */
  async getEmail(id, options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    const includeRaw = options.includeRaw === true ? 1 : 0;
    const params = new URLSearchParams({ email: address, include_raw: String(includeRaw) });
    const { data } = await this.authed(
      `/api/email/${encodeURIComponent(String(id))}?${params}`,
      { email: address },
    );
    if (!data?.success || !data.data) {
      throw new GptMailError(data?.error || `Email ${id} tidak ditemukan`, {
        code: 'GPTMAIL_EMAIL_FAILED',
        status: 404,
        details: data,
      });
    }
    return normalizeEmailDetail(data.data);
  }

  /**
   * @param {string} id
   * @param {{ email?: string }} [options]
   */
  async deleteEmail(id, options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    const { data } = await this.authed(
      `/api/email/${encodeURIComponent(String(id))}?email=${encodeURIComponent(address)}`,
      { method: 'DELETE', email: address },
    );
    if (!data?.success) {
      throw new GptMailError(data?.error || `Email ${id} tidak bisa dihapus`, {
        code: 'GPTMAIL_DELETE_FAILED',
        details: data,
      });
    }
    return { id: String(id), deleted: true };
  }

  /**
   * Kosongkan inbox; server menghapus per batch selama `has_more` benar.
   * @param {{ email?: string, maxBatches?: number }} [options]
   */
  async clearInbox(options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    const maxBatches = nonnegativeInteger(options.maxBatches, 20, 'maxBatches');
    let removed = 0;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const { data } = await this.authed(
        `/api/emails/clear?email=${encodeURIComponent(address)}`,
        { method: 'DELETE', email: address },
      );
      if (!data?.success) {
        throw new GptMailError(data?.error || 'Inbox tidak bisa dikosongkan', {
          code: 'GPTMAIL_CLEAR_FAILED',
          details: data,
        });
      }
      removed += Math.max(0, Math.floor(Number(data.data?.count) || 0));
      if (!data.data?.has_more) return { email: address, removed, complete: true, batches: batch + 1 };
    }
    return { email: address, removed, complete: false, batches: maxBatches };
  }

  /**
   * Stream inbox SSE. Event yang mungkin: `open`, `connected`, `new_email`,
   * `stream_complete`, `error`, `end`.
   *
   * @param {object} [options]
   * @param {string} [options.email]
   * @param {string} [options.token]
   * @param {number} [options.since]
   * @param {number} [options.durationMs] berhenti setelah durasi ini (0 = selamanya)
   * @param {number} [options.maxEvents] berhenti setelah N event data
   * @param {boolean} [options.reconnect] sambung ulang bila server menutup koneksi
   * @param {AbortSignal} [options.signal]
   */
  async *streamInbox(options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    let token = options.token ?? this.token;
    if (!token) token = (await this.openInbox(address, { includeEmails: false })).auth.token;

    const durationMs = nonnegativeInteger(options.durationMs, 0, 'durationMs');
    const maxEvents = nonnegativeInteger(options.maxEvents, 0, 'maxEvents');
    const reconnect = options.reconnect !== false;
    const reconnectDelays = Array.isArray(options.reconnectDelays) ? options.reconnectDelays : STREAM_RECONNECT_DELAYS;
    const startedAt = Date.now();
    let cursor = Math.max(0, Math.floor(Number(options.since || 0)));
    let delivered = 0;
    let attempt = 0;

    const timeLeft = () => (durationMs > 0 ? durationMs - (Date.now() - startedAt) : Infinity);

    while (!options.signal?.aborted) {
      if (timeLeft() <= 0) break;
      const lease = makeLease(options.signal, this.streamIdleMs, `stream ${address}`);
      let received = false;
      let completed = false;
      try {
        const url = new URL('/api/emails/stream', this.baseUrl);
        url.searchParams.set('email', address);
        if (cursor) url.searchParams.set('since', String(cursor));

        const response = await this.fetchImpl(url, {
          headers: this._headers({ accept: 'text/event-stream', 'x-inbox-token': token }),
          redirect: 'follow',
          signal: lease.signal,
          cache: 'no-store',
        });
        this.cookies.capture(response);

        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => '');
          if (response.status === 401 || response.status === 403) {
            token = (await this.renewToken({ email: address })).auth.token;
            continue;
          }
          throw errorForResponse(response, text);
        }

        yield { type: 'open', email: address, cursor, status: response.status };

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!options.signal?.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          received = true;
          attempt = 0;
          lease.tough();
          buffer += decoder.decode(value, { stream: true });

          const blocks = buffer.split(/\n\n+/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            const parsed = parseSseBlock(block);
            if (!parsed) continue;
            const payload = parsed.data ?? {};
            if (Number.isFinite(Number(payload.cursor))) cursor = Number(payload.cursor);

            const event = { ...payload, type: payload.type ?? parsed.event };
            // Heartbeat `cursor` hanya memperbarui posisi, tidak perlu diteruskan.
            if (event.type === 'cursor' && !event.emails && !event.email) continue;
            if (event.type === 'new_email' && event.email) {
              yield { type: 'new_email', email: event.email, cursor, raw: payload };
            } else if (event.type === 'connected') {
              yield {
                type: 'connected',
                email: address,
                cursor,
                emails: Array.isArray(event.emails) ? event.emails : [],
                raw: payload,
              };
            } else {
              yield { ...event, cursor, raw: payload };
            }

            delivered += 1;
            if (event.type === 'stream_complete') completed = true;
            if (maxEvents > 0 && delivered >= maxEvents) return;
          }
          if (timeLeft() <= 0) return;
        }
      } catch (error) {
        if (options.signal?.aborted) return;
        const normalized = normalizeFetchError(error, `stream ${address}`);
        if (normalized.code === 'GPTMAIL_TIMEOUT' && received) {
          attempt = 0;
        } else if (!received || !isRetryable(normalized)) {
          yield { type: 'error', email: address, error: normalized.toJSON() };
          if (!reconnect) throw normalized;
        }
      } finally {
        lease.cleanup();
      }

      if (!reconnect) return;
      const waitMs = completed || received
        ? 1_000
        : reconnectDelays[Math.min(attempt, reconnectDelays.length - 1)];
      if (!received) attempt += 1;
      if (timeLeft() <= waitMs) {
        await sleep(Math.max(0, timeLeft()), options.signal).catch(() => {});
        break;
      }
      await sleep(waitMs, options.signal);
    }
  }

  /**
   * Kumpulkan event stream sampai durasi/jumlah event tercapai.
   * @param {object} [options]
   */
  async collectStream(options = {}) {
    const events = [];
    const emails = [];
    for await (const event of this.streamInbox(options)) {
      events.push(event);
      if (event.type === 'new_email') emails.push(event.email);
      if (event.type === 'connected' && Array.isArray(event.emails)) emails.push(...event.emails);
    }
    return {
      email: normalizeEmailAddress(options.email ?? this.email),
      events,
      emails,
      new_emails: emails.length,
    };
  }

  /**
   * Tunggu satu email yang cocok dengan filter (polling, tanpa SSE).
   * @param {object} [options]
   * @param {string} [options.email]
   * @param {(email: any) => boolean} [options.filter]
   * @param {string} [options.subjectIncludes]
   * @param {string} [options.fromIncludes]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.pollIntervalMs]
   * @param {boolean} [options.skipExisting] abaikan email yang sudah ada saat pemanggilan
   * @param {AbortSignal} [options.signal]
   */
  async waitForEmail(options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    const timeoutMs = positiveNumber(options.timeoutMs, 120_000, 'timeoutMs');
    const pollIntervalMs = positiveNumber(options.pollIntervalMs, 3_000, 'pollIntervalMs');
    const startedAt = Date.now();
    let baseline = null;

    const matches = (email) => {
      if (options.subjectIncludes && !String(email?.subject || '').toLowerCase().includes(String(options.subjectIncludes).toLowerCase())) {
        return false;
      }
      if (options.fromIncludes && !String(email?.from_address || '').toLowerCase().includes(String(options.fromIncludes).toLowerCase())) {
        return false;
      }
      return !options.filter || Boolean(options.filter(email));
    };

    while (Date.now() - startedAt < timeoutMs) {
      if (options.signal?.aborted) break;
      const inbox = await this.listEmails({ email: address });
      const ids = new Set(inbox.emails.map((email) => String(email?.id ?? '')));
      if (baseline === null) {
        baseline = options.skipExisting ? ids : new Set();
        if (options.skipExisting) {
          await sleep(Math.min(pollIntervalMs, Math.max(0, timeoutMs - (Date.now() - startedAt))), options.signal);
          continue;
        }
      }
      const fresh = inbox.emails.filter((email) => !baseline.has(String(email?.id ?? '')));
      for (const email of fresh) {
        if (!matches(email)) continue;
        return { ...email, email_address: email.email_address ?? address };
      }
      await sleep(Math.min(pollIntervalMs, Math.max(0, timeoutMs - (Date.now() - startedAt))), options.signal);
    }
    throw new GptMailError(`Tidak ada email yang cocok dalam ${timeoutMs}ms`, { code: 'GPTMAIL_WAIT_TIMEOUT' });
  }

  /** @param {{ password: string, email?: string }} options */
  async unlockPrivateDomain(options = {}) {
    const address = normalizeEmailAddress(options.email ?? this.email);
    const password = String(options.password ?? '');
    if (!password) throw new GptMailError('Password domain privat wajib diisi', { code: 'GPTMAIL_BAD_INPUT', status: 400 });
    const { data } = await this.request('/api/private-domains/unlock', {
      method: 'POST',
      body: { email: address, password },
    });
    if (!data?.success || !data.auth?.token) {
      throw new GptMailError(data?.error || 'Domain privat tidak bisa dibuka', {
        code: 'GPTMAIL_PRIVATE_UNLOCK_FAILED',
        status: 403,
        details: data,
      });
    }
    this.email = address;
    this.token = data.auth.token;
    this.tokenExpiresAt = data.auth.expires_at ?? null;
    return {
      email: address,
      domain: data.data?.domain ?? hostFromEmail(address),
      linked: Boolean(data.data?.linked),
      auth: { token: data.auth.token, expires_at: data.auth.expires_at ?? null },
    };
  }

  async getStats() {
    const { data } = await this.request('/api/stats');
    if (!data?.success || !data.data) {
      throw new GptMailError(data?.error || 'Statistik tidak bisa dibaca', { code: 'GPTMAIL_STATS_FAILED' });
    }
    return data.data;
  }

  async generateIdentity() {
    const { data } = await this.request('/api/generate-identity');
    if (!data?.full_name) {
      throw new GptMailError('Identitas acak tidak tersedia', { code: 'GPTMAIL_IDENTITY_FAILED' });
    }
    return data;
  }
}

export function createGptMailSession(options = {}) {
  return new GptMailSession(options);
}

function envelope(result, message) {
  return { status: 200, success: true, message, source: 'gptmail', result };
}

function sessionFor(options) {
  return options.session instanceof GptMailSession ? options.session : createGptMailSession(options);
}

/** Buat alamat baru (acak, nama kustom, atau domain kustom) beserta token inbox. */
export async function createGptMailInbox(options = {}) {
  const session = sessionFor(options);
  const inbox = await session.createInbox(options);
  return envelope(inbox, 'Inbox GPTMail berhasil dibuat');
}

/** Ambil katalog domain publik + subdomain. */
export async function listGptMailDomains(options = {}) {
  const session = sessionFor(options);
  const catalog = await session.listDomains({ bootstrap: true, domain: options.domain });
  return envelope(catalog, 'Katalog domain GPTMail berhasil diambil');
}

/** Baca daftar email sebuah inbox. */
export async function readGptMailInbox(options = {}) {
  const session = sessionFor(options);
  const inbox = await session.listEmails(options);
  return envelope(inbox, 'Inbox GPTMail berhasil dibaca');
}

/** Baca satu email lengkap dengan teks, HTML, lampiran, dan kode verifikasi. */
export async function readGptMailEmail(id, options = {}) {
  const session = sessionFor(options);
  const email = await session.getEmail(id, options);
  return envelope(email, 'Email GPTMail berhasil dibaca');
}

/** Hapus satu email. */
export async function deleteGptMailEmail(id, options = {}) {
  const session = sessionFor(options);
  const result = await session.deleteEmail(id, options);
  return envelope(result, 'Email GPTMail berhasil dihapus');
}

/** Kosongkan seluruh inbox. */
export async function clearGptMailInbox(options = {}) {
  const session = sessionFor(options);
  const result = await session.clearInbox(options);
  return envelope(result, 'Inbox GPTMail dikosongkan');
}

/** Ikuti stream inbox dan kumpulkan event sampai durasi/jumlah event. */
export async function streamGptMailInbox(options = {}) {
  const session = sessionFor(options);
  const result = await session.collectStream(options);
  return envelope(result, 'Stream inbox GPTMail selesai');
}

/** Statistik situs. */
export async function gptMailStats(options = {}) {
  const session = sessionFor(options);
  return envelope(await session.getStats(), 'Statistik GPTMail berhasil diambil');
}

/** Identitas acak (nama, gender, alamat, telepon) untuk mengisi form. */
export async function gptMailIdentity(options = {}) {
  const session = sessionFor(options);
  return envelope(await session.generateIdentity(), 'Identitas acak GPTMail berhasil dibuat');
}

/**
 * Dispatcher tunggal, dipakai adapter CLI.
 * @param {object} options
 * @param {'inbox'|'generate'|'domains'|'stream'|'read'|'delete'|'clear'|'stats'|'identity'} [options.action]
 */
export async function gptmailToolkit(options = {}) {
  switch (options.action ?? 'inbox') {
    case 'domains':
      return listGptMailDomains(options);
    case 'generate':
    case 'inbox':
      return createGptMailInbox(options);
    case 'stream':
      return streamGptMailInbox(options);
    case 'read':
      return readGptMailEmail(options.id, options);
    case 'delete':
      return deleteGptMailEmail(options.id, options);
    case 'clear':
      return clearGptMailInbox(options);
    case 'stats':
      return gptMailStats(options);
    case 'identity':
      return gptMailIdentity(options);
    default:
      throw new GptMailError(`Aksi tidak dikenal: ${options.action}`, { code: 'GPTMAIL_BAD_INPUT', status: 400 });
  }
}

export default gptmailToolkit;
export { normalizeEmailDetail as parseEmailDetail, findVerificationCode as extractVerificationCode };
