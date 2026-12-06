/**
 * HTTP fetcher dengan timeout, retry, dan rotasi user-agent sederhana.
 * Dipakai untuk target yang tidak butuh browser (HTML statis / API JSON).
 */
const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Mobile Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} url
 * @param {object} [options]
 * @param {Record<string,string>} [options.headers]
 * @param {'json'|'text'|'buffer'} [options.as]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.retries]
 * @param {number} [options.backoffMs]
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function fetchTarget(url, options = {}) {
  const {
    headers = {},
    as = 'text',
    timeoutMs = 30_000,
    retries = 2,
    backoffMs = 1_000,
    fetchImpl = globalThis.fetch,
  } = options;

  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetch tidak tersedia di runtime ini');
  }

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        headers: { 'user-agent': DEFAULT_UA, accept: '*/*', ...headers },
        redirect: 'follow',
        signal: controller.signal,
      });

      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const error = new Error(`HTTP ${response.status} untuk ${url}`);
        error.status = response.status;
        error.retryable = retryable;
        throw error;
      }

      const body =
        as === 'json'
          ? await response.json()
          : as === 'buffer'
            ? new Uint8Array(await response.arrayBuffer())
            : await response.text();

      return {
        url: response.url || url,
        status: response.status,
        headers: Object.fromEntries(response.headers?.entries?.() ?? []),
        body,
      };
    } catch (error) {
      lastError = error;
      const retryable = error.retryable !== false && error.name !== 'AbortError';
      if (attempt === retries || !retryable) break;
      await sleep(backoffMs * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError;
}

export { DEFAULT_UA };
