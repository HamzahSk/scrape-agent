/**
 * HTTP client per-target: base URL, cookie jar, header default (UA/Origin/Referer/CSRF),
 * retry 429/5xx, dan normalisasi error jadi ScrapeError.
 *
 * Pola pemakaian (seperti youtube-toolkit.js):
 *
 *   const client = createClient({ baseUrl: 'https://situs.com' });
 *   const html = await client.getText('/tools/apa-saja');
 *   client.useHeaders({ 'X-CSRF-TOKEN': csrfDariHtml });
 *   const data = await client.postJson('/api/analyze', { url });
 */
import { CookieJar } from './cookies.js';
import { ScrapeError, apiError } from './errors.js';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} options
 * @param {string} options.baseUrl origin target, mis. `https://youtubetoolkit.com`
 * @param {string} [options.userAgent]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.retries]
 * @param {number} [options.backoffMs]
 * @param {Record<string,string>} [options.headers]
 * @param {CookieJar} [options.cookies]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 */
export function createClient(options = {}) {
  const {
    baseUrl,
    userAgent = DEFAULT_USER_AGENT,
    timeoutMs = 30_000,
    retries = 1,
    backoffMs = 800,
    headers: initialHeaders = {},
    cookies = new CookieJar(),
    fetchImpl = globalThis.fetch,
    signal,
  } = options;

  if (!baseUrl) throw new TypeError('createClient membutuhkan baseUrl');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch tidak tersedia di runtime ini');

  const origin = new URL(baseUrl).origin;
  const extraHeaders = { ...initialHeaders };

  function resolve(route) {
    const url = new URL(route, baseUrl);
    if (url.origin !== origin) {
      throw new ScrapeError(`Route ${route} menunjuk host lain (${url.origin})`, { code: 'SCRAPE_BAD_ROUTE' });
    }
    return url;
  }

  function buildHeaders(accept) {
    return {
      'user-agent': userAgent,
      accept,
      ...(cookies.size ? { cookie: cookies.header() } : {}),
      ...extraHeaders,
    };
  }

  /**
   * @param {string} route
   * @param {object} [requestOptions]
   * @param {'GET'|'POST'} [requestOptions.method]
   * @param {unknown} [requestOptions.body]
   * @param {'json'|'text'} [requestOptions.as]
   * @param {string} [requestOptions.accept]
   * @param {Record<string,string>} [requestOptions.headers]
   * @param {number} [requestOptions.retries]
   * @param {AbortSignal} [requestOptions.signal]
   */
  async function request(route, requestOptions = {}) {
    const {
      method = 'GET',
      body,
      as = 'json',
      accept = as === 'json' ? 'application/json' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      headers: callHeaders = {},
      retries: maxRetries = retries,
      signal: callSignal,
    } = requestOptions;

    const url = resolve(route);
    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const controller = new AbortController();
      const abortFromParent = () => controller.abort(callSignal?.reason);
      if (callSignal?.aborted) controller.abort(callSignal.reason);
      else callSignal?.addEventListener?.('abort', abortFromParent, { once: true });
      const timer = setTimeout(() => controller.abort(new ScrapeError(`Timeout ${timeoutMs}ms: ${url.pathname}`, { code: 'SCRAPE_TIMEOUT' })), timeoutMs);

      try {
        const response = await fetchImpl(url, {
          method,
          headers: {
            ...buildHeaders(accept),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...callHeaders,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'follow',
          signal: controller.signal,
        });

        cookies.capture(response);

        if (!response.ok) {
          throw await buildHttpError(response, url);
        }

        if (as === 'text') {
          const text = await response.text();
          return { data: text, status: response.status, url: response.url || url.href, headers: response.headers };
        }

        let parsed;
        try {
          parsed = await response.json();
        } catch {
          throw new ScrapeError(`Respons bukan JSON valid (HTTP ${response.status}) dari ${url.pathname}`, {
            code: 'SCRAPE_BAD_JSON',
            status: response.status,
          });
        }
        return { data: parsed, status: response.status, url: response.url || url.href, headers: response.headers };
      } catch (error) {
        lastError = normalizeError(error, url);
        const retryable = lastError.status === 429 || (lastError.status ?? 0) >= 500 || lastError.code === 'SCRAPE_TIMEOUT';
        if (attempt === maxRetries || !retryable) break;
        await sleep(backoffMs * (attempt + 1));
      } finally {
        clearTimeout(timer);
        callSignal?.removeEventListener?.('abort', abortFromParent);
      }
    }

    throw lastError;
  }

  return {
    baseUrl,
    origin,
    cookies,
    resolve,
    useHeaders(headers) {
      Object.assign(extraHeaders, headers);
      return this;
    },
    /** @param {string} route */
    getText: (route, requestOptions = {}) => request(route, { ...requestOptions, as: 'text' }),
    /** @param {string} route */
    getJson: (route, requestOptions = {}) => request(route, { ...requestOptions, as: 'json' }),
    /**
     * @param {string} route
     * @param {unknown} [payload]
     */
    postJson: (route, payload = {}, requestOptions = {}) =>
      request(route, { ...requestOptions, method: 'POST', body: payload, as: 'json' }),
  };
}

/**
 * @param {Response} response
 * @param {URL} url
 */
async function buildHttpError(response, url) {
  let data = null;
  const text = await response.text().catch(() => '');
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text.slice(0, 200) };
    }
  }
  const error = apiError(data, `HTTP ${response.status} dari ${url.pathname}`, 'SCRAPE_HTTP_ERROR');
  error.status = response.status;
  return error;
}

/**
 * @param {unknown} error
 * @param {URL} url
 */
function normalizeError(error, url) {
  if (error instanceof ScrapeError) {
    if (error.status == null && /HTTP (\d{3})/.exec(error.message || '')) {
      error.status = Number(/HTTP (\d{3})/.exec(error.message)[1]);
    }
    return error;
  }
  if (error?.name === 'AbortError') {
    return new ScrapeError(`Permintaan dibatalkan/di-timeout: ${url.pathname}`, { code: 'SCRAPE_TIMEOUT', cause: error });
  }
  return new ScrapeError(`Gagal menghubungi ${url.origin}: ${error?.message ?? error}`, {
    code: 'SCRAPE_NETWORK_ERROR',
    cause: error,
  });
}
