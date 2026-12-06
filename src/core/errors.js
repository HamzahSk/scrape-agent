/**
 * Error terstruktur untuk scraper: selalu bawa `code` supaya CLI/CI bisa membedakan
 * gagal jaringan, gagal parsing, limit provider, dan input salah.
 */
export class ScrapeError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number|null, cause?: unknown, details?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'ScrapeError';
    this.code = options.code ?? 'SCRAPE_FAILED';
    this.status = options.status ?? null;
    this.details = options.details ?? null;
  }

  toJSON() {
    return { name: this.name, code: this.code, status: this.status, message: this.message };
  }
}

/**
 * Normalisasi error dari body JSON provider (pola `message` + `limit_reached`).
 *
 * @param {unknown} data body respons provider
 * @param {string} fallback pesan default
 * @param {string} [code]
 */
export function apiError(data, fallback, code = 'SCRAPE_API_ERROR') {
  const payload = /** @type {{ message?: string, limit_reached?: boolean, code?: string }} */ (data ?? {});
  const message = payload.message || fallback;
  return new ScrapeError(message, {
    code: payload.limit_reached ? 'SCRAPE_LIMIT_REACHED' : payload.code || code,
    details: payload.limit_reached ? { limitReached: true } : null,
  });
}

/** @param {unknown} error */
export function isRetryable(error) {
  if (!(error instanceof ScrapeError)) {
    return error instanceof Error && error.name !== 'AbortError' && !/HTTP 4\d\d/.test(error.message);
  }
  if (error.code === 'SCRAPE_LIMIT_REACHED') return false;
  if (error.status == null) return error.code !== 'SCRAPE_BAD_INPUT';
  return error.status === 429 || error.status >= 500;
}
